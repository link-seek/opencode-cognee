/**
 * Durable local capture queue.
 *
 * Transactional-outbox semantics: entries are appended atomically, every entry
 * has an idempotency id, a send is marked uncertain before it leaves the
 * process, and an uncertain entry is reconciled before it is retried. Transient
 * failures are scheduled with bounded exponential backoff instead of blocking
 * the head of the queue forever.
 */

import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, readdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { scrub } from "./lib.ts"

export const OUTBOX_SCHEMA_VERSION = 1
export const OUTBOX_DEFAULT_ROOT = join(homedir(), ".local", "share", "opencode", "cognee")
export const MAX_SEEN = 100_000
export const MAX_ATTEMPTS = 8

export type Entry = {
  type: "qa" | "trace" | "episode"
  [key: string]: unknown
}

type Pending = {
  id: string
  session: string
  entry: Entry
  uncertain?: boolean
  attempts?: number
  nextAttemptAt?: number
  lastError?: string
}

type State = {
  schemaVersion: number
  identity?: string
  pending: Pending[]
  seen: string[]
}

export type OutboxStatus = { pending: number; uncertain: number; saved: number; blocked: number }

export function outboxHash(value: string, length = 24): string {
  return createHash("sha256").update(value).digest("hex").slice(0, length)
}

export function outboxRoot(): string {
  return process.env.COGNEE_STATE_DIR || OUTBOX_DEFAULT_ROOT
}

/** Identities with pending work, used to re-arm the retry watcher after a restart. */
export function pendingOutboxIdentities(root = outboxRoot()): string[] {
  let files: string[] = []
  try {
    files = readdirSync(root).filter((name) => name.endsWith(".json"))
  } catch {
    return []
  }
  const identities = new Set<string>()
  for (const name of files) {
    try {
      const state = JSON.parse(readFileSync(join(root, name), "utf8")) as State
      if (state.identity && Array.isArray(state.pending) && state.pending.length > 0) identities.add(state.identity)
    } catch {
      // A corrupt file must not prevent other identities from retrying.
    }
  }
  return [...identities]
}

function backoffMs(attempts: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 10 * 60_000)
}

function definiteFailure(error: unknown): boolean {
  const status = (error as { status?: unknown })?.status
  if (typeof status === "number") return status >= 400 && status < 500 && status !== 408 && status !== 425 && status !== 429
  // Test and older clients throw plain Errors; 4xx there is a definite rejection.
  return /(?:request|login) failed \((?:400|401|403|404|422)\)/.test(String(error))
}

export class Outbox {
  readonly file: string
  readonly identity?: string
  private running?: Promise<void>

  constructor(namespace: string, root = outboxRoot(), identity?: string) {
    this.identity = identity
    mkdirSync(root, { recursive: true, mode: 0o700 })
    this.file = join(root, outboxHash(namespace) + ".json")
  }

  private migrate(raw: unknown): State {
    const state = (raw ?? {}) as Partial<State>
    if (!Array.isArray(state.pending) || !Array.isArray(state.seen)) throw new Error("invalid outbox state")
    return {
      schemaVersion: OUTBOX_SCHEMA_VERSION,
      identity: state.identity ?? this.identity,
      pending: state.pending,
      seen: state.seen,
    }
  }

  private read(): State {
    try {
      const raw = JSON.parse(readFileSync(this.file, "utf8")) as unknown
      return this.migrate(raw)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { schemaVersion: OUTBOX_SCHEMA_VERSION, identity: this.identity, pending: [], seen: [] }
      }
      throw error
    }
  }

  private write(state: State): void {
    const temp = this.file + "." + randomUUID()
    writeFileSync(temp, JSON.stringify(state), { mode: 0o600 })
    renameSync(temp, this.file)
  }

  private lock<T>(run: () => T): T {
    const path = this.file + ".lock"
    try {
      mkdirSync(path, { mode: 0o700 })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const recovery = path + ".recovery"
      mkdirSync(recovery, { mode: 0o700 })
      try {
        const owner = Number(readFileSync(join(path, "pid"), "utf8"))
        if (!Number.isSafeInteger(owner) || owner <= 0) throw new Error("outbox lock owner unknown")
        try {
          process.kill(owner, 0)
          throw new Error("outbox busy")
        } catch (probe) {
          if ((probe as NodeJS.ErrnoException).code !== "ESRCH") throw probe
        }
        rmSync(path, { recursive: true })
        mkdirSync(path, { mode: 0o700 })
        writeFileSync(join(path, "pid"), String(process.pid), { mode: 0o600 })
      } finally {
        rmSync(recovery, { recursive: true })
      }
    }
    writeFileSync(join(path, "pid"), String(process.pid), { mode: 0o600 })
    try {
      return run()
    } finally {
      rmSync(path, { recursive: true })
    }
  }

  /** Returns true when a new item was actually queued. */
  enqueue(id: string, session: string, entry: Entry): boolean {
    return this.lock(() => {
      const state = this.read()
      state.identity = this.identity ?? state.identity
      if (state.seen.includes(id) || state.pending.some((item) => item.id === id)) return false
      state.pending.push({ id, session, entry: scrubEntry(entry), attempts: 0, nextAttemptAt: 0 })
      this.write(state)
      return true
    })
  }

  status(): OutboxStatus {
    const state = this.read()
    const now = Date.now()
    return {
      pending: state.pending.length,
      uncertain: state.pending.filter((item) => item.uncertain).length,
      saved: state.seen.length,
      blocked: state.pending.filter((item) => item.attempts && item.attempts >= MAX_ATTEMPTS).length,
    }
  }

  /**
   * Re-drive pending items. `running` collapses concurrent callers.
   *
   * Items are attempted in queue order but a backed-off or unresolved item is
   * skipped for this pass instead of stalling everything behind it: one poisoned
   * entry used to block the whole transcript. Each pass attempts an item at most
   * once, so immediate retries (`nextAttemptAt = 0`) cannot spin. Items still
   * backed off when the pass ends are left for the retry watcher.
   */
  flush(send: (item: Pending) => Promise<void>, committed: (item: Pending) => Promise<boolean>): Promise<void> {
    if (this.running) return this.running
    this.running = (async () => {
      const attempted = new Set<string>()
      let failure: unknown
      for (;;) {
        const now = Date.now()
        const item = this.lock(() => {
          const state = this.read()
          const next = state.pending.find(
            (candidate) => !attempted.has(candidate.id) && (candidate.uncertain || (candidate.nextAttemptAt ?? 0) <= now),
          )
          if (!next) return undefined
          const copy = { ...next }
          next.uncertain = true
          this.write(state)
          return copy
        })
        if (!item) break
        attempted.add(item.id)
        if (item.uncertain) {
          if (await committed(item)) {
            this.ack(item)
            continue
          }
          const attempts = (item.attempts ?? 0) + 1
          if (attempts < MAX_ATTEMPTS) {
            this.schedule(item, attempts, "uncertain: not committed")
            continue
          }
          // Reconciliation never found the entry. After MAX_ATTEMPTS prefer a
          // possible duplicate over a permanently stuck queue.
          this.lock(() => {
            const state = this.read()
            const pending = state.pending.find((candidate) => candidate.id === item.id)
            if (pending) {
              pending.uncertain = false
              pending.attempts = attempts
              pending.nextAttemptAt = 0
              pending.lastError = "uncertain: retry limit reached"
              this.write(state)
            }
          })
          continue
        }
        try {
          await send(item)
        } catch (error) {
          failure = error
          const attempts = (item.attempts ?? 0) + 1
          const definite = definiteFailure(error)
          this.lock(() => {
            const state = this.read()
            const pending = state.pending.find((candidate) => candidate.id === item.id)
            if (pending) {
              pending.uncertain = !definite
              pending.attempts = attempts
              pending.nextAttemptAt = definite ? 0 : Date.now() + backoffMs(attempts)
              pending.lastError = String(error).slice(0, 300)
              this.write(state)
            }
          })
          continue
        }
        this.ack(item)
      }
      // Surface the failure so callers can report degraded capture, but only
      // after the rest of the queue got its chance.
      if (failure !== undefined) throw failure
    })().finally(() => {
      this.running = undefined
    })
    return this.running
  }

  private ack(item: Pending): void {
    this.lock(() => {
      const state = this.read()
      state.pending = state.pending.filter((candidate) => candidate.id !== item.id)
      if (!state.seen.includes(item.id)) state.seen.push(item.id)
      if (state.seen.length > MAX_SEEN) state.seen = state.seen.slice(-MAX_SEEN)
      this.write(state)
    })
  }

  private schedule(item: Pending, attempts: number, error: string): void {
    this.lock(() => {
      const state = this.read()
      const pending = state.pending.find((candidate) => candidate.id === item.id)
      if (pending) {
        pending.attempts = attempts
        pending.nextAttemptAt = Date.now() + backoffMs(attempts)
        pending.lastError = error
        this.write(state)
      }
    })
  }
}

function scrubEntry(entry: Entry): Entry {
  const walk = (value: unknown): unknown => {
    if (typeof value === "string") return scrub(value)
    if (Array.isArray(value)) return value.map(walk)
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v)]))
    return value
  }
  return walk(entry) as Entry
}
