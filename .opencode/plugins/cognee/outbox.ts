/**
 * Durable local capture queue.
 *
 * Shape and failure semantics follow the official Cognee OpenCode hook:
 * prompts / QA / tool traces are written atomically under $CACHEDIR, a stale
 * process lock is recovered by PID, every entry has an idempotency id, and an
 * entry is marked `uncertain` before it is sent. An uncertain entry is never
 * resent until the backend confirms it is absent; explicit 4xx rejections clear
 * the marker so the entry can be retried after the cause is fixed.
 */

import { createHash, randomUUID } from "node:crypto"
import { mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { scrub } from "./lib.ts"

export const OUTBOX_DEFAULT_ROOT = join(homedir(), ".local", "share", "opencode", "cognee")

export type Entry = {
  type: "qa" | "trace" | "episode"
  [key: string]: unknown
}

type Pending = { id: string; session: string; entry: Entry; uncertain?: boolean }
type State = { pending: Pending[]; seen: string[] }

export type OutboxStatus = { pending: number; uncertain: number; saved: number }

export function outboxHash(value: string, length = 24): string {
  return createHash("sha256").update(value).digest("hex").slice(0, length)
}

export class Outbox {
  readonly file: string
  private running?: Promise<void>

  constructor(namespace: string, root = INBOX_ROOT()) {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    this.file = join(root, outboxHash(namespace) + ".json")
  }

  private read(): State {
    try {
      const state = JSON.parse(readFileSync(this.file, "utf8")) as State
      if (!Array.isArray(state.pending) || !Array.isArray(state.seen)) throw new Error("invalid outbox state")
      return state
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { pending: [], seen: [] }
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

  enqueue(id: string, session: string, entry: Entry): void {
    this.lock(() => {
      const state = this.read()
      if (state.seen.includes(id) || state.pending.some((item) => item.id === id)) return
      state.pending.push({ id, session, entry: scrubEntry(entry) })
      this.write(state)
    })
  }

  status(): OutboxStatus {
    const state = this.read()
    return {
      pending: state.pending.length,
      uncertain: state.pending.filter((item) => item.uncertain).length,
      saved: state.seen.length,
    }
  }

  /** Re-drive pending items. `running` collapses concurrent callers. */
  flush(send: (item: Pending) => Promise<void>, committed: (item: Pending) => Promise<boolean>): Promise<void> {
    if (this.running) return this.running
    this.running = (async () => {
      for (;;) {
        const item = this.lock(() => {
          const state = this.read()
          const next = state.pending[0]
          if (!next) return undefined
          const copy = { ...next }
          next.uncertain = true
          this.write(state)
          return copy
        })
        if (!item) return
        if (item.uncertain) {
          if (!(await committed(item))) return
        } else {
          try {
            await send(item)
          } catch (error) {
            if (/(?:request|login) failed \((?:400|401|403|404|422|429)\)/.test(String(error))) {
              this.lock(() => {
                const state = this.read()
                const pending = state.pending.find((candidate) => candidate.id === item.id)
                if (pending) pending.uncertain = false
                this.write(state)
              })
            }
            throw error
          }
        }
        this.lock(() => {
          const state = this.read()
          state.pending = state.pending.filter((candidate) => candidate.id !== item.id)
          if (!state.seen.includes(item.id)) state.seen.push(item.id)
          if (state.seen.length > 20_000) state.seen = state.seen.slice(-20_000)
          this.write(state)
        })
      }
    })().finally(() => {
      this.running = undefined
    })
    return this.running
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

function INBOX_ROOT(): string {
  return process.env.COGNEE_STATE_DIR ? process.env.COGNEE_STATE_DIR : OUTBOX_DEFAULT_ROOT
}
