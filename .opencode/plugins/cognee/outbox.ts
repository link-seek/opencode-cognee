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
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync, rmdirSync, readdirSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { scrub } from "./lib.ts"

export const OUTBOX_SCHEMA_VERSION = 1
export const OUTBOX_DEFAULT_ROOT = join(homedir(), ".local", "share", "opencode", "cognee")
export const MAX_SEEN = 100_000
export const MAX_ATTEMPTS = 8

/**
 * Lock staleness budgets.
 *
 * The journal lock is a directory that records the owning `pid`. Liveness is
 * judged by `pid` *plus* the owning process's start token: in a container the
 * server is always pid 1, so a pid-only check can never tell "the process that
 * died mid-write" from "the process that is running now", and every restart
 * would inherit a lock that looks held forever.
 *
 * `LOCK_SELF_TTL_MS` covers our own leaked lock (all critical sections here are
 * synchronous, so our own lock cannot legitimately be older than a few ms).
 * `LOCK_UNKNOWN_TTL_MS` covers a lock directory whose owner record is missing
 * (e.g. unlink succeeded but rmdir failed on NFS). `LOCK_FALLBACK_TTL_MS`
 * covers a live foreign owner that hung inside its section.
 */
const LOCK_SELF_TTL_MS = 2_000
const LOCK_UNKNOWN_TTL_MS = 10_000
const LOCK_FALLBACK_TTL_MS = Number(process.env.COGNEE_OUTBOX_LOCK_TTL_MS ?? 30_000)

export class OutboxBusy extends Error {
  constructor() {
    super("outbox busy")
    this.name = "OutboxBusy"
  }
}

export class OutboxUnavailable extends Error {
  constructor(cause: unknown) {
    super(`outbox unavailable: ${String(cause)}`)
    this.name = "OutboxUnavailable"
  }
}

type LockOwner = { pid: number; start?: string }

function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
  } catch {
    // Runtime without Atomics.wait: skip the pause, the TTL path still applies.
  }
}

/**
 * `starttime` (field 22 of /proc/self/stat) is stable for a process lifetime and
 * differs after a restart even when the pid is reused (always the case for pid 1
 * in a container). Falls back to a monotonic origin on non-Linux hosts.
 */
export function processStartToken(): string {
  try {
    const stat = readFileSync("/proc/self/stat", "utf8")
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
    const start = fields[19]
    if (start) return `start:${start}`
  } catch {
    // Not Linux.
  }
  return `origin:${Math.round(performance.timeOrigin ?? 0)}`
}

function readLockOwner(path: string): LockOwner | undefined {
  let raw: string
  try {
    raw = readFileSync(join(path, "pid"), "utf8").trim()
  } catch {
    return undefined
  }
  if (!raw) return undefined
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as Partial<LockOwner>
      if (Number.isSafeInteger(parsed.pid) && (parsed.pid as number) > 0) {
        return { pid: parsed.pid as number, start: typeof parsed.start === "string" ? parsed.start : undefined }
      }
    } catch {
      // Corrupt owner record: treat as unknown.
    }
    return undefined
  }
  // Legacy record (bare pid) written by older plugin versions.
  const pid = Number(raw)
  return Number.isSafeInteger(pid) && pid > 0 ? { pid } : undefined
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code !== "ESRCH"
  }
}

function pathAgeMs(path: string): number {
  try {
    return Date.now() - statSync(path).mtimeMs
  } catch {
    return Number.POSITIVE_INFINITY
  }
}

function bestEffortRemove(path: string): void {
  try {
    rmSync(path, { recursive: true, force: true })
  } catch {
    // NFS silly-renames an open file to .nfsXXXX, so rmdir reports ENOTEMPTY.
  }
  try {
    rmSync(join(path, "pid"), { force: true })
  } catch {
    // Already gone.
  }
  for (let attempt = 0; attempt < 3 && existsSync(path); attempt++) {
    try {
      rmdirSync(path)
    } catch {
      sleepSync(2)
    }
  }
}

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
  readonly token = processStartToken()
  private readonly lockPath: string
  private running?: Promise<void>
  private unavailableReason?: string
  private lastFailure?: string

  constructor(namespace: string, root = outboxRoot(), identity?: string) {
    this.identity = identity
    this.file = join(root, outboxHash(namespace) + ".json")
    this.lockPath = this.file + ".lock"
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 })
    } catch (error) {
      // A missing or unwritable state directory must degrade capture, not the
      // agent: every write becomes a no-op instead of throwing into a hook.
      this.unavailableReason = String(error)
    }
  }

  /** True when the journal cannot be used at all (read-only/unwritable state dir). */
  get unavailable(): boolean {
    return this.unavailableReason !== undefined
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

  private note(error: unknown): void {
    this.lastFailure = String(error).slice(0, 300)
  }

  /**
   * Is the existing lock directory reclaimable?
   *
   * Reclaiming is the default answer; "busy" is reserved for a live foreign
   * owner inside a fresh section. Anything else (dead pid, reused pid, missing
   * owner record, aged directory) is a leftover that would otherwise block the
   * outbox forever.
   */
  private reclaimable(): boolean {
    const age = pathAgeMs(this.lockPath)
    const owner = readLockOwner(this.lockPath)
    if (!owner) return age >= LOCK_UNKNOWN_TTL_MS
    if (owner.pid === process.pid) {
      // Different start token => the pid was reused by a newer process
      // (containers always restart as pid 1). Same token => our own section was
      // interrupted by a kill; every section here is synchronous.
      if (owner.start !== undefined && owner.start !== this.token) return true
      return age >= LOCK_SELF_TTL_MS
    }
    if (owner.start !== undefined && owner.start === this.token) return true
    if (!pidAlive(owner.pid)) return true
    return age >= LOCK_FALLBACK_TTL_MS
  }

  private acquire(): void {
    if (this.unavailableReason !== undefined) throw new OutboxUnavailable(this.unavailableReason)
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        mkdirSync(this.lockPath, { mode: 0o700 })
        writeFileSync(
          join(this.lockPath, "pid"),
          JSON.stringify({ pid: process.pid, start: this.token }),
          { mode: 0o600 },
        )
        return
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === "EEXIST") {
          if (!this.reclaimable()) throw new OutboxBusy()
          bestEffortRemove(this.lockPath)
          sleepSync(5)
          continue
        }
        // EACCES/ENOSPC/EROFS and friends: capture degrades, callers stay alive.
        this.note(error)
        throw new OutboxUnavailable(error)
      }
    }
    throw new OutboxUnavailable(this.lastFailure ?? "lock reclaim did not converge")
  }

  private release(): void {
    bestEffortRemove(this.lockPath)
    if (existsSync(this.lockPath)) {
      // Released but not removed (NFS silly-rename is the usual cause). The
      // next acquisition reclaims it after LOCK_UNKNOWN_TTL_MS.
      this.note("lock release left a stale directory")
    }
  }

  private lock<T>(run: () => T): T {
    this.acquire()
    try {
      return run()
    } finally {
      this.release()
    }
  }

  /** Lock without surfacing busy/unavailable: background work skips a pass. */
  private attempt<T>(run: () => T): T | undefined {
    try {
      return this.lock(run)
    } catch (error) {
      this.note(error)
      return undefined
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
    try {
      const state = this.read()
      const now = Date.now()
      return {
        pending: state.pending.length,
        uncertain: state.pending.filter((item) => item.uncertain).length,
        saved: state.seen.length,
        blocked: state.pending.filter((item) => item.attempts && item.attempts >= MAX_ATTEMPTS).length,
      }
    } catch (error) {
      this.note(error)
      return { pending: 0, uncertain: 0, saved: 0, blocked: 0 }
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
        const item = this.attempt(() => {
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
          this.attempt(() => {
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
          this.attempt(() => {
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
    this.attempt(() => {
      const state = this.read()
      state.pending = state.pending.filter((candidate) => candidate.id !== item.id)
      if (!state.seen.includes(item.id)) state.seen.push(item.id)
      if (state.seen.length > MAX_SEEN) state.seen = state.seen.slice(-MAX_SEEN)
      this.write(state)
    })
  }

  private schedule(item: Pending, attempts: number, error: string): void {
    this.attempt(() => {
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
