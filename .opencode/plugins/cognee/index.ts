/**
 * OpenCode v2 -> Cognee long-term memory plugin (REST transport).
 *
 * Design notes (see the RFC in issue #2 and README.md):
 * - Identity comes from the session instruction entry `auth.user_id` (set by the SSO
 *   gateway), never from model/prompt input. No identity -> no recall, no capture.
 * - Every identity logs in to Cognee as its own user and writes to `u_<identity>`.
 *   Dataset isolation is enforced by Cognee EBAC, not by this plugin.
 * - Recall is retrieval-only (CHUNKS), no LLM call. Capture runs on session idle and
 *   is distilled with one transient model call (debounced).
 * - Secrets are scrubbed before anything leaves the process.
 */

import type { Plugin as PluginNS } from "@opencode/plugin"
import {
  DEFAULT_DATASET_PREFIX,
  DEFAULT_IDENTITY_KEY,
  cogneeSessionId,
  extractQAPairs,
  hash,
  parseUsers,
  qaMarker,
  renderMemory,
  safeDatasetName,
  scrub,
  truncate,
  type RecallHit,
  type SessionMessage,
  type UserCredential,
} from "./lib.ts"
import { Outbox, pendingOutboxIdentities, type Entry } from "./outbox.ts"
import {
  buildCapturePolicy,
  capturePolicyFromEnv,
  isCogneeSelfReference,
  redactValue,
} from "./capture-policy.ts"
import { trimRecallText } from "./recall-text.ts"

// Named budgets (ms unless noted). Recall runs on the prompt path: keep the
// recall budget short and fail-open so a slow Cognee never stalls the user.
const BROKER_LOGIN_CAP_MS = 20_000
const DIRECT_LOGIN_CAP_MS = 20_000
const REMEMBER_TIMEOUT_MS = 150_000
const RECALL_TIMEOUT_MS = 20_000
const BREAKER_OPEN_MS = 60_000
const BREAKER_THRESHOLD = 3
const LOGIN_COOLDOWN_MS = 45_000
const CAPTURE_FAIL_BACKOFF_MS = 300_000

const INTENT_RE =
  /(上次|之前|以前|历史|记得|回忆|为什么|当初|当时|决定|结论|踩坑|教训|约定|规范|previous|last time|remember|earlier|decision|why did|what did we)/i

const EPISODE_PROMPT = `You are a memory distiller for a coding agent.
Turn the transcript into at most one durable memory entry.

Rules:
- Markdown, at most 1200 characters.
- Sections: "## Request", "## Outcome", "## Decisions", "## Errors", "## Tags".
- Keep only knowledge that cannot be derived from the repository: user preferences,
  decisions and their reasons, corrections, unresolved bugs, environment facts.
- Never include secrets, tokens, passwords, private keys, API keys, or personal data.
- Do not include tool output verbatim; summarize it.
- If nothing is worth keeping, output exactly: SKIP
- Write in the same language as the transcript.`

export {
  buildTranscript,
  hash,
  parseUsers,
  renderMemory,
  safeDatasetName,
  scrub,
  truncate,
  type RecallHit,
  type SessionMessage,
  type UserCredential,
} from "./lib.ts"

export interface Cfg {
  baseUrl: string
  users: Record<string, UserCredential>
  staticToken: string
  brokerUrl: string
  brokerToken: string
  defaultUser: string
  allowDefaultIdentity: boolean
  identityKey: string
  datasetPrefix: string
  capture: boolean
  captureMode: "remember" | "add"
  captureQa: boolean
  captureTrace: boolean
  capturePrompt: boolean
  compactionAnchor: boolean
  captureTools: CapturePolicyOptionsSource
  captureDenyTools: CapturePolicyOptionsSource
  captureDenyPaths: CapturePolicyOptionsSource
  captureRedact: boolean
  captureRedactPatterns: CapturePolicyOptionsSource
  recall: boolean
  recallTopK: number
  recallEveryTurn: boolean
  recallSearchType: string
  compactionRecall: boolean
  improveOnIdle: boolean
  project: string
  idleDebounceMs: number
  idleSettleMs: number
  minTranscriptChars: number
  timeoutMs: number
  maxInjectChars: number
  maxTranscriptChars: number
  maxCaptureChars: number
  stateDir: string
  debug: boolean
}

type CapturePolicyOptionsSource = string | readonly string[] | undefined

export { DEFAULT_DATASET_PREFIX, DEFAULT_IDENTITY_KEY } from "./lib.ts"

function envFlag(value: string | undefined, dflt: boolean) {
  if (value === undefined || value === "") return dflt
  return !["0", "false", "no", "off"].includes(value.toLowerCase())
}

function envInt(value: string | undefined, dflt: number) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : dflt
}

function envCaptureMode(value: string | undefined): "remember" | "add" {
  const mode = (value ?? "remember").trim().toLowerCase()
  if (mode === "remember" || mode === "add") return mode
  warn(`unknown COGNEE_CAPTURE_MODE=${value}; falling back to "remember"`)
  return "remember"
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Cfg {
  const users = parseUsers(env.COGNEE_USERS)
  const singleEmail = env.COGNEE_USER_EMAIL
  const singlePassword = env.COGNEE_USER_PASSWORD
  const singleUser = env.COGNEE_USER || env.COGNEE_DEFAULT_USER
  if (singleUser && singleEmail && singlePassword && !users[singleUser]) {
    users[singleUser] = { email: singleEmail, password: singlePassword }
  }
  return {
    baseUrl: (env.COGNEE_BASE_URL ?? "http://cognee.cognee-trial.svc.cluster.local:8001").replace(/\/+$/, ""),
    users,
    staticToken: env.COGNEE_TOKEN ?? "",
    brokerUrl: (env.COGNEE_BROKER_URL ?? "").replace(/\/+$/, ""),
    brokerToken: env.COGNEE_BROKER_TOKEN ?? "",
    defaultUser: env.COGNEE_DEFAULT_USER ?? "",
    allowDefaultIdentity: envFlag(env.COGNEE_ALLOW_DEFAULT_IDENTITY, Boolean(env.COGNEE_DEFAULT_USER)),
    identityKey: env.COGNEE_IDENTITY_KEY ?? DEFAULT_IDENTITY_KEY,
    datasetPrefix: env.COGNEE_DATASET_PREFIX ?? DEFAULT_DATASET_PREFIX,
    capture: envFlag(env.COGNEE_CAPTURE, true),
    captureMode: envCaptureMode(env.COGNEE_CAPTURE_MODE),
    captureQa: envFlag(env.COGNEE_CAPTURE_QA, true),
    captureTrace: envFlag(env.COGNEE_CAPTURE_TRACE, true),
    capturePrompt: envFlag(env.COGNEE_CAPTURE_PROMPT, true),
    compactionAnchor: envFlag(env.COGNEE_COMPACTION_ANCHOR, true),
    captureTools: env.COGNEE_CAPTURE_TOOLS,
    captureDenyTools: env.COGNEE_CAPTURE_DENY_TOOLS,
    captureDenyPaths: env.COGNEE_CAPTURE_DENY_PATHS,
    captureRedact: envFlag(env.COGNEE_CAPTURE_REDACT, true),
    captureRedactPatterns: env.COGNEE_CAPTURE_REDACT_PATTERNS,
    recall: envFlag(env.COGNEE_RECALL, true),
    recallTopK: envInt(env.COGNEE_RECALL_TOP_K, 8),
    recallEveryTurn: envFlag(env.COGNEE_RECALL_EVERY_TURN, true),
    recallSearchType: env.COGNEE_RECALL_SEARCH_TYPE ?? "CHUNKS",
    compactionRecall: envFlag(env.COGNEE_COMPACTION_RECALL, true),
    improveOnIdle: envFlag(env.COGNEE_IMPROVE_ON_IDLE, true),
    project: env.COGNEE_PROJECT ?? env.COGNEE_PROJECT_NODE_SET ?? "",
    idleDebounceMs: envInt(env.COGNEE_IDLE_DEBOUNCE_MS, 120_000),
    idleSettleMs: envInt(env.COGNEE_IDLE_SETTLE_MS, 300_000),
    minTranscriptChars: envInt(env.COGNEE_MIN_TRANSCRIPT_CHARS, 20),
    timeoutMs: envInt(env.COGNEE_TIMEOUT_MS, 15_000),
    maxInjectChars: envInt(env.COGNEE_MAX_INJECT_CHARS, 4_000),
    maxTranscriptChars: envInt(env.COGNEE_MAX_TRANSCRIPT_CHARS, 24_000),
    maxCaptureChars: envInt(env.COGNEE_MAX_CAPTURE_CHARS, 8_000),
    stateDir: env.COGNEE_STATE_DIR ?? "",
    debug: envFlag(env.COGNEE_DEBUG, false),
  }
}

function log(cfg: Cfg, ...args: unknown[]) {
  if (cfg.debug) console.error("[opencode-cognee]", ...args)
}

function warn(...args: unknown[]) {
  console.error("[opencode-cognee]", ...args)
}

function tokenExpiry(token: string): number {
  try {
    const payload = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"))
    return typeof payload.exp === "number" ? payload.exp * 1000 : 0
  } catch {
    return 0
  }
}

export class CogneeError extends Error {
  readonly status: number
  readonly body: string

  constructor(message: string, status: number, body: string) {
    super(message)
    this.status = status
    this.body = body
  }
}

/** Minimal Cognee REST client bound to one identity. */
export class CogneeClient {
  private token = ""
  private tokenExpiresAt = 0
  private readonly datasets = new Map<string, string>()
  private failures = 0
  private openUntil = 0
  private loginInflight: Promise<void> | null = null
  private datasetInflight: Promise<string> | null = null
  private loginCooldownUntil = 0
  private lastLoginError: unknown = null
  readonly cfg: Cfg
  readonly identity: string

  constructor(cfg: Cfg, identity: string) {
    this.cfg = cfg
    this.identity = identity
  }

  private creds(): UserCredential | undefined {
    return this.cfg.users[this.identity]
  }

  private async login(): Promise<void> {
    if (this.cfg.brokerUrl) {
      const res = await fetch(`${this.cfg.brokerUrl}/token`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${this.cfg.brokerToken}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ identity: this.identity }),
        signal: AbortSignal.timeout(Math.min(this.cfg.timeoutMs, BROKER_LOGIN_CAP_MS)),
      })
      if (!res.ok) {
        const text = await res.text().catch(() => "")
        throw new CogneeError(`token broker rejected ${this.identity}: ${res.status}`, res.status, text.slice(0, 300))
      }
      const data = (await res.json()) as { token?: string; expiresAt?: number }
      if (!data.token) throw new CogneeError("token broker returned no token", 500, "")
      this.token = data.token
      // NOTE: `||`, not `??` — tokenExpiry() returns 0 (not nullish) for opaque tokens.
      this.tokenExpiresAt = data.expiresAt || tokenExpiry(this.token) || Date.now() + 50 * 60_000
      log(this.cfg, `broker token for ${this.identity}`)
      return
    }
    if (this.cfg.staticToken) {
      if (this.identity !== this.cfg.defaultUser) {
        throw new CogneeError(`static token mode only allows identity ${this.cfg.defaultUser}`, 401, "")
      }
      this.token = this.cfg.staticToken
      const exp = tokenExpiry(this.token)
      this.tokenExpiresAt = exp || Date.now() + 50 * 60_000
      return
    }
    const creds = this.creds()
    if (!creds) throw new CogneeError(`no Cognee credentials for identity ${this.identity}`, 401, "")
    const body = new URLSearchParams({
      username: creds.email,
      password: creds.password,
      grant_type: "password",
    })
    const res = await fetch(`${this.cfg.baseUrl}/api/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(Math.min(this.cfg.timeoutMs, DIRECT_LOGIN_CAP_MS)),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => "")
      throw new CogneeError(`Cognee login failed for ${this.identity}: ${res.status}`, res.status, text.slice(0, 300))
    }
    const data = (await res.json()) as { access_token?: string }
    if (!data.access_token) throw new CogneeError("Cognee login returned no access_token", 500, "")
    this.token = data.access_token
    this.tokenExpiresAt = tokenExpiry(this.token) || Date.now() + 50 * 60_000
    log(this.cfg, `logged in as ${this.identity}`)
  }

  private async ensureToken(force = false): Promise<void> {
    if (!force && this.token && Date.now() < this.tokenExpiresAt - 30_000) return
    if (!force && this.loginInflight) {
      await this.loginInflight
      return
    }
    if (!force && Date.now() < this.loginCooldownUntil) throw this.lastLoginError
    const attempt = (async () => {
      try {
        await this.login()
      } catch (error) {
        // Negative result: back off so bad credentials don't hammer Cognee per query.
        this.loginCooldownUntil = Date.now() + LOGIN_COOLDOWN_MS
        this.lastLoginError = error
        throw error
      }
    })()
    if (!force) this.loginInflight = attempt
    try {
      await attempt
    } finally {
      if (!force && this.loginInflight === attempt) this.loginInflight = null
    }
  }

  private breakerOpen(): boolean {
    return Date.now() < this.openUntil
  }

  private tripBreaker() {
    this.failures++
    if (this.failures >= BREAKER_THRESHOLD) {
      this.openUntil = Date.now() + BREAKER_OPEN_MS
      this.failures = 0
      warn(`Cognee circuit open for ${this.identity} (60s)`)
    }
  }

  /**
   * `rebuildBody` rebuilds a one-shot request body (e.g. FormData) for the 401
   * retry; without it a consumed multipart body would be re-sent empty.
   */
  private async request(
    path: string,
    init: RequestInit = {},
    timeoutMs?: number,
    retry = true,
    rebuildBody?: () => BodyInit,
  ): Promise<Response> {
    if (this.breakerOpen()) throw new CogneeError("Cognee circuit open", 503, "")
    await this.ensureToken()
    const headers = new Headers(init.headers)
    headers.set("authorization", `Bearer ${this.token}`)
    let res: Response
    try {
      res = await fetch(`${this.cfg.baseUrl}${path}`, {
        ...init,
        headers,
        signal: init.signal ?? AbortSignal.timeout(timeoutMs ?? this.cfg.timeoutMs),
      })
    } catch (error) {
      this.tripBreaker()
      throw error
    }
    if (res.status === 401 && retry) {
      await this.ensureToken(true)
      return this.request(
        path,
        rebuildBody ? { ...init, body: rebuildBody() } : init,
        timeoutMs,
        false,
      )
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "")
      // Deterministic client errors (ACL, bad request) must not open the circuit:
      // retrying them is pointless and would DoS this identity's memory for 60s.
      if (res.status >= 400 && res.status < 500) {
        throw new CogneeError(`Cognee ${init.method ?? "GET"} ${path} -> ${res.status}`, res.status, text.slice(0, 500))
      }
      this.tripBreaker()
      throw new CogneeError(`Cognee ${init.method ?? "GET"} ${path} -> ${res.status}`, res.status, text.slice(0, 500))
    }
    this.failures = 0
    return res
  }

  /** Forget a cached dataset id (e.g. after a 403/404 using it). */
  dropDataset(): void {
    this.datasets.delete(safeDatasetName(this.identity, this.cfg.datasetPrefix))
  }

  /** Delete the whole dataset bound to this client (operator/test cleanup). */
  async deleteDataset(datasetId?: string): Promise<boolean> {
    const id = datasetId ?? (await this.ensureDataset())
    try {
      const res = await this.request(`/api/v1/datasets/${id}`, { method: "DELETE" })
      await res.text()
      this.dropDataset()
      return true
    } catch (error) {
      if (error instanceof CogneeError && error.status === 404) return false
      throw error
    }
  }

  async ensureDataset(): Promise<string> {
    const name = safeDatasetName(this.identity, this.cfg.datasetPrefix)
    const cached = this.datasets.get(name)
    if (cached) return cached
    if (this.datasetInflight) return this.datasetInflight
    const run = (async () => {
      const listed = (await (await this.request("/api/v1/datasets")).json()) as Array<{ id: string; name: string }>
      const found = listed.find((d) => d.name === name)
      if (found) {
        this.datasets.set(name, found.id)
        return found.id
      }
      try {
        const res = await this.request("/api/v1/datasets", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ name }),
        })
        const created = (await res.json()) as { id: string; name: string }
        // Cache under the requested name: server-side normalization must not
        // defeat the cache on the next call.
        this.datasets.set(name, created.id)
        log(this.cfg, `created dataset ${created.name}`)
        return created.id
      } catch (error) {
        if (error instanceof CogneeError && error.status === 409) {
          // Lost a create race: re-list and use the winner's id.
          const relisted = (await (await this.request("/api/v1/datasets")).json()) as Array<{
            id: string
            name: string
          }>
          const winner = relisted.find((d) => d.name === name)
          if (winner) {
            this.datasets.set(name, winner.id)
            return winner.id
          }
        }
        throw error
      }
    })()
    this.datasetInflight = run
    try {
      return await run
    } finally {
      if (this.datasetInflight === run) this.datasetInflight = null
    }
  }

  /** Run `fn` with the dataset id; on 403/404 evict the cached id and retry once. */
  private async withFreshDataset<T>(fn: (datasetId: string) => Promise<T>): Promise<T> {
    try {
      return await fn(await this.ensureDataset())
    } catch (error) {
      if (error instanceof CogneeError && (error.status === 403 || error.status === 404)) {
        this.dropDataset()
        return fn(await this.ensureDataset())
      }
      throw error
    }
  }

  async add(text: string, nodeSets: string[]): Promise<void> {
    const buildForm = (datasetId: string) => {
      const form = new FormData()
      form.append("raw_data", text)
      form.append("datasetId", datasetId)
      for (const tag of nodeSets) form.append("node_set", tag)
      form.append("run_in_background", "true")
      return form
    }
    await this.withFreshDataset(async (datasetId) => {
      await this.request(
        "/api/v1/add",
        { method: "POST", body: buildForm(datasetId) },
        REMEMBER_TIMEOUT_MS,
        true,
        () => buildForm(datasetId),
      )
    })
  }

  async remember(text: string, nodeSets: string[], allowNoNodeSet = true): Promise<void> {
    const buildForm = (datasetId: string, tags: string[]) => {
      const form = new FormData()
      form.append("raw_data", text)
      form.append("datasetId", datasetId)
      for (const tag of tags) form.append("node_set", tag)
      form.append("self_improvement", "false")
      form.append("run_in_background", "true")
      return form
    }
    await this.withFreshDataset(async (datasetId) => {
      try {
        await this.request(
          "/api/v1/remember",
          { method: "POST", body: buildForm(datasetId, nodeSets) },
          REMEMBER_TIMEOUT_MS,
          true,
          () => buildForm(datasetId, nodeSets),
        )
      } catch (error) {
        // 同 entry()：会话已 pin 了别的 node_set 时，省略 tag 写一次即可（官方允许）。
        if (allowNoNodeSet && error instanceof CogneeError && error.status === 409) {
          await this.remember(text, [], false)
          return
        }
        throw error
      }
    })
  }

  /** Store a typed session entry (qa/trace) against the identity's dataset. */
  async entry(sessionId: string, entry: Entry, allowNoNodeSet = true): Promise<void> {
    await this.withFreshDataset(async (datasetId) => {
      let res: Response
      try {
        res = await this.request(
          "/api/v1/remember/entry",
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              dataset_id: datasetId,
              session_id: sessionId,
              entry,
            }),
          },
          REMEMBER_TIMEOUT_MS,
        )
      } catch (error) {
        // 409 = 该会话已 pin 了另一个 node_set。官方允许后续写入「省略」node_set，
        // 所以这里退化成不带 tag 的写入，而不是把整条记忆当永久失败丢掉。
        if (allowNoNodeSet && error instanceof CogneeError && error.status === 409) {
          await this.entry(sessionId, { ...entry, node_set: [] }, false)
          return
        }
        throw error
      }
      const data = (await res.json().catch(() => ({}))) as { status?: string; error?: string }
      if (data.error || data.status === "errored") throw new CogneeError("Cognee rejected the session entry", 422, "")
    })
  }

  /** Ask Cognee to distil the session into graph memory. 404/405/422 = unsupported. */
  async improve(sessionId: string): Promise<void> {
    await this.withFreshDataset(async (datasetId) => {
      await this.request(
        "/api/v1/improve",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            dataset_id: datasetId,
            session_ids: [sessionId],
            run_in_background: true,
          }),
        },
        REMEMBER_TIMEOUT_MS,
      )
    })
  }

  /** Delete one captured item by Cognee data id. */
  async forget(dataId: string): Promise<void> {
    if (!dataId || !/^[0-9a-f-]{16,}$/i.test(dataId)) throw new CogneeError("dataId must be a UUID-like id", 400, "")
    await this.withFreshDataset(async (datasetId) => {
      await this.request(
        "/api/v1/forget",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ datasetId, dataId }),
        },
        REMEMBER_TIMEOUT_MS,
      )
    })
  }

  /** Register/heartbeat the Cognee agent session when the server supports it. */
  async lifecycle(sessionId: string, remove = false): Promise<boolean> {
    try {
      await this.request(
        `/api/v1/agents/${remove ? "unregister" : "register"}`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(remove
            ? { agent_session_name: sessionId }
            : { agent_session_name: sessionId, session_id: sessionId, dataset_names: [safeDatasetName(this.identity, this.cfg.datasetPrefix)], type: "opencode", source: "api", memory_mode: "hybrid" }),
        },
        5_000,
        false,
      )
      return true
    } catch (error) {
      if (error instanceof CogneeError && (error.status === 404 || error.status === 405)) return false
      throw error
    }
  }

  /** Best-effort reconciliation for an uncertain replay. */
  async hasEntry(sessionId: string, marker: string): Promise<boolean> {
    try {
      const res = await this.request(`/api/v1/sessions/${encodeURIComponent(sessionId)}`, { method: "GET" }, 5_000)
      const text = await res.text()
      return marker.length > 0 && text.includes(marker)
    } catch {
      return false
    }
  }

  async recall(query: string, topK: number, searchType = "CHUNKS"): Promise<RecallHit[]> {
    return this.withFreshDataset(async (datasetId) => {
      const res = await this.request(
        "/api/v1/recall",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            query,
            datasetIds: [datasetId],
            searchType,
            onlyContext: true,
            topK,
          }),
        },
        RECALL_TIMEOUT_MS,
      )
      const payload = (await res.json()) as unknown
      const candidate = (value: unknown): unknown[] => {
        if (Array.isArray(value)) return value
        if (value && typeof value === "object") {
          const record = value as Record<string, unknown>
          if (Array.isArray(record.results)) return record.results
          if (Array.isArray(record.search_result)) return record.search_result
          if (typeof record.search_result === "string") return [record.search_result]
          if (typeof record.text === "string" || typeof record.answer === "string" || typeof record.context === "string") return [record]
        }
        return []
      }
      const items = candidate(payload)
      const out: RecallHit[] = []
      for (const item of items) {
        if (typeof item === "string") {
          if (item.trim()) out.push({ text: item.trim() })
          continue
        }
        if (!item || typeof item !== "object") continue
        const record = item as Record<string, unknown>
        const text = [record.text, record.answer, record.context].find(
          (v): v is string => typeof v === "string" && Boolean(v.trim()),
        )
        if (!text) continue
        out.push({
          text: text.trim(),
          dataset: typeof record.dataset_name === "string" ? record.dataset_name : undefined,
          source: typeof record.source === "string" ? record.source : undefined,
          dataId: typeof record.data_id === "string" ? record.data_id : typeof record.id === "string" ? record.id : undefined,
        })
      }
      return out
    })
  }
}

/** Extract text from one request message (`{role,content}` or `{type,text}`). */
function requestMessageText(message: unknown): string {
  const m = message as { role?: string; type?: string; text?: unknown; content?: unknown; parts?: unknown }
  if ((m?.role ?? m?.type) !== "user") return ""
  if (typeof m.text === "string") return m.text
  if (typeof m.content === "string") return m.content
  for (const source of [m.content, m.parts]) {
    if (!Array.isArray(source)) continue
    const text = source
      .filter((p): p is { type: string; text: string } => Boolean(p) && p.type === "text" && typeof p.text === "string")
      .map((p) => p.text)
      .join("\n")
    if (text) return text
  }
  return ""
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

const plugin: PluginNS.Plugin = {
  id: "cognee",
  async setup(ctx) {
    const cfg = loadConfig()
    if (cfg.brokerUrl && Object.keys(cfg.users).length > 0) {
      warn(`COGNEE_USERS is set but ignored in broker mode for ${Object.keys(cfg.users).join(",")}; keep passwords only in the broker Secret`)
    }
    const clients = new Map<string, CogneeClient>()
    const outboxes = new Map<string, Outbox>()
    const knownIdentities = new Set<string>()
    const pumps = new Map<string, Promise<void>>()
    const identityCache = new Map<string, { value: string | null; at: number }>()
    const recallCache = new Map<string, { sig: string; text: string; identity: string }>()
    const lastCapture = new Map<string, { hash: string; at: number }>()
    const captureInflight = new Set<string>()
    const captureFailAt = new Map<string, number>()
    const lastImprove = new Map<string, number>()
    const policy = buildCapturePolicy({
      tools: cfg.captureTools,
      denyTools: cfg.captureDenyTools,
      denyPaths: cfg.captureDenyPaths,
      redact: cfg.captureRedact,
      redactPatterns: cfg.captureRedactPatterns,
    })
    if (policy.error) warn(`capture disabled: ${policy.error}`)
    if (policy.redactError) warn(`capture redaction disabled: ${policy.redactError}`)

    const clientFor = (identity: string) => {
      let client = clients.get(identity)
      if (!client) {
        client = new CogneeClient(cfg, identity)
        clients.set(identity, client)
      }
      return client
    }

    /**
     * Resolve the identity bound to this session. `auth.user_id` is set by the trusted
     * gateway through `session.instructions.entry`; model/prompt text is never used.
     */
    const resolveIdentity = async (sessionID: string): Promise<string | null> => {
      const cached = identityCache.get(sessionID)
      if (cached && Date.now() - cached.at < 5_000) return cached.value
      let value: string | null = null
      try {
        const entries = await ctx.session.instructions.entry.list({ sessionID })
        const entry = entries.find((e) => e.key === cfg.identityKey)
        if (entry) {
          value = typeof entry.value === "string" && entry.value.trim() ? entry.value.trim() : null
        } else if (cfg.allowDefaultIdentity) {
          value = cfg.defaultUser || null
        }
      } catch (error) {
        // Never bind a shared default identity on a failed lookup.
        log(cfg, `identity lookup failed for ${sessionID}: ${String(error)}`)
        value = null
      }
      if (value && cfg.brokerUrl) {
        // Broker is the authority; it rejects unknown identities at token time.
      } else if (value && cfg.staticToken && value !== cfg.defaultUser) {
        warn(`static token mode cannot serve identity ${value}; memory disabled for this session`)
        value = null
      } else if (value && !cfg.staticToken && !cfg.users[value]) {
        warn(`identity ${value} has no Cognee credentials; memory disabled for this session`)
        value = null
      }
      identityCache.set(sessionID, { value, at: Date.now() })
      return value
    }

    const currentProject = () => cfg.project || ""
    // node_set 是会话级「不可变分区键」：cognee 在会话首次带 tag 的写入时把它 pin 住，
    // 之后必须重复或省略，不同集合直接 409（SessionNodeSetConflictError）。
    // 因此这里不能放 `date:<today>` 这类会变的 tag —— 跨零点的长会话必然冲突。
    const nodeSets = () => {
      const sets = ["episode"]
      if (currentProject()) sets.push(`project:${currentProject()}`)
      return sets
    }

    const outboxFor = (identity: string) => {
      const key = `${cfg.baseUrl}|${identity}|${safeDatasetName(identity, cfg.datasetPrefix)}`
      let outbox = outboxes.get(key)
      if (!outbox) {
        outbox = new Outbox(key, cfg.stateDir || undefined, identity)
        outboxes.set(key, outbox)
      }
      return outbox
    }

    const canonicalSession = (sessionID: string) => cogneeSessionId("opencode", sessionID)

    const captureText = (value: unknown): string => {
      if (policy.redactError) return ""
      let redacted = value
      try {
        redacted = redactValue(value, policy)
      } catch {
        redacted = value
      }
      const text = typeof redacted === "string" ? redacted : safeJson(redacted)
      return truncate(text, cfg.maxCaptureChars)
    }

    const pump = (identity: string): Promise<void> => {
      const existing = pumps.get(identity)
      if (existing) return existing
      const outbox = outboxFor(identity)
      const run = outbox
        .flush(
          async (item) => {
            const client = clientFor(identity)
            if (item.entry.type === "qa" || item.entry.type === "trace") {
              await client.entry(item.session, item.entry)
            } else if (item.entry.type === "episode") {
              const text = String(item.entry.text ?? "")
              if (text) await client.remember(text, nodeSets())
            }
          },
          async (item) => {
            if (item.entry.type !== "qa" && item.entry.type !== "trace") return false
            const marker = item.entry.type === "qa" ? String(item.entry.context ?? "") : String((item.entry.method_params as { cognee_capture_id?: unknown } | undefined)?.cognee_capture_id ?? "")
            if (!marker) return false
            return clientFor(identity).hasEntry(item.session, marker)
          },
        )
        .catch((error) => {
          captureFailAt.set(identity, Date.now())
          log(cfg, `outbox pump paused: ${String(error)}`)
        })
        .finally(() => {
          pumps.delete(identity)
        })
      pumps.set(identity, run)
      return run
    }

    // Capture is best-effort. An outbox problem (busy lock, read-only state
    // directory, full disk) must degrade memory capture, never fail the caller's
    // turn: a throwing capture hook used to turn every prompt into a 500.
    const captureWarnAt = new Map<string, number>()
    const warnCapture = (identity: string, error: unknown): void => {
      const now = Date.now()
      if (now - (captureWarnAt.get(identity) ?? 0) < 60_000) return
      captureWarnAt.set(identity, now)
      log(cfg, `capture skipped (outbox degraded): ${String(error)}`)
    }

    const enqueue = (identity: string, id: string, session: string, entry: Entry): boolean => {
      knownIdentities.add(identity)
      let added = false
      try {
        added = outboxFor(identity).enqueue(id, session, entry)
        if (added) void pump(identity)
      } catch (error) {
        warnCapture(identity, error)
        return false
      }
      return added
    }

    // Re-arm retries after a restart and while the user is idle. One timer for
    // the whole plugin; Outbox's own nextAttemptAt prevents hammering.
    const retryTimer = setInterval(() => {
      for (const identity of knownIdentities) void pump(identity)
    }, 30_000)
    retryTimer.unref()

    // Recover identities with persisted pending work that predates this process.
    for (const identity of pendingOutboxIdentities(cfg.stateDir || undefined)) {
      knownIdentities.add(identity)
      void pump(identity)
    }

    const injectMemory = (event: { messages: unknown[]; system: unknown[] }, text: string) => {
      event.messages.unshift({ role: "user", content: [{ type: "text", text }] } as never)
      event.system.push({ type: "text", text } as never)
    }

    const recallFor = async (identity: string, query: string, sessionID: string): Promise<string> => {
      if (!query.trim()) return ""
      try {
        const hits = await clientFor(identity).recall(truncate(query, 2_000), cfg.recallTopK, cfg.recallSearchType)
        if (!hits.length) return ""
        const cleaned = hits.map((hit) => {
          try {
            const trimmed = trimRecallText(hit.text, truncate(query, 2_000), cogneeSessionId("opencode", sessionID))
            return trimmed.context || hit.text
          } catch {
            return hit.text
          }
        })
        return renderMemory(cleaned.map((text) => ({ text })), cfg.maxInjectChars)
      } catch (error) {
        warn(`recall failed for ${identity}: ${String(error)}`)
        return ""
      }
    }

    if (cfg.captureQa) {
      await ctx.session.hook("experimental.idle", async ({ sessionID, background }) => {
        if (background.length > 0) return
        const identity = await resolveIdentity(sessionID)
        if (!identity) return
        const previous = lastCapture.get(sessionID)
        if (previous && Date.now() - previous.at < cfg.idleDebounceMs) return
        const failAt = captureFailAt.get(sessionID) ?? 0
        if (Date.now() - failAt < CAPTURE_FAIL_BACKOFF_MS) return
        if (captureInflight.has(sessionID)) return
        captureInflight.add(sessionID)
        try {
          void clientFor(identity).lifecycle(canonicalSession(sessionID)).catch(() => {})
          const messages = await ctx.session.context({ sessionID })
          const pairs = extractQAPairs(messages as SessionMessage[], cfg.maxCaptureChars)
          if (!pairs.length) return
          const newHash = hash(JSON.stringify(pairs))
          if (previous?.hash === newHash) return
          for (const pair of pairs) {
            if (pair.question.length + pair.answer.length < cfg.minTranscriptChars) continue
            if (pair.question.includes("长期记忆") || pair.question.includes("该用户的私有记忆")) continue
            const id = hash(`${sessionID}:qa:${pair.id ?? pair.question}`)
            enqueue(identity, id, canonicalSession(sessionID), {
              type: "qa",
              question: captureText(pair.question),
              answer: captureText(pair.answer),
              context: qaMarker(id),
              node_set: nodeSets(),
            } satisfies Entry)
          }
          lastCapture.set(sessionID, { hash: newHash, at: Date.now() })
          log(cfg, `queued ${pairs.length} QA pair(s) for ${identity}`)
          await pump(identity).catch(() => {})
          const status = outboxFor(identity).status()
          if (cfg.improveOnIdle && status.pending === 0 && status.uncertain === 0) {
            const last = lastImprove.get(sessionID) ?? 0
            if (Date.now() - last > 5 * 60_000) {
              lastImprove.set(sessionID, Date.now())
              await clientFor(identity).improve(canonicalSession(sessionID)).catch((error) => {
                log(cfg, `improve skipped: ${String(error)}`)
              })
            }
          }
        } catch (error) {
          warn(`capture failed for ${identity}: ${String(error)}`)
          captureFailAt.set(sessionID, Date.now())
        } finally {
          captureInflight.delete(sessionID)
        }
      })
    }

    if (cfg.capturePrompt) {
      await ctx.session.hook("prompt", async (input) => {
        try {
          const identity = await resolveIdentity(input.sessionID)
          if (!identity) return
          const text = String((input.prompt as { text?: unknown })?.text ?? "").trim()
          if (!text) return
          const id = hash(`${input.sessionID}:prompt:${input.messageID}`)
          void clientFor(identity).lifecycle(canonicalSession(input.sessionID)).catch(() => {})
          enqueue(identity, id, canonicalSession(input.sessionID), {
            type: "trace",
            origin_function: "opencode.user_prompt",
            status: "success",
            generate_feedback_with_llm: false,
            method_params: { cognee_capture_id: id, input: captureText(text) },
            method_return_value: "",
            node_set: nodeSets(),
          } satisfies Entry)
        } catch (error) {
          // Never let prompt capture abort the turn (see captureWarnAt above).
          log(cfg, `prompt capture skipped: ${String(error)}`)
        }
      })
    }

    if (cfg.captureTrace) {
      await ctx.tool.hook("execute.after", async (input) => {
        if (input.tool.startsWith("cognee.") || input.tool.startsWith("memory_")) return
        if (policy.error) return
        if (isCogneeSelfReference(input.input)) return
        if (!policy.allowTool(input.tool, input.input)) return
        const identity = await resolveIdentity(input.sessionID)
        if (!identity) return
        const id = hash(`${input.sessionID}:tool:${input.id}`)
        const status = input.status === "completed" ? "success" : "error"
        enqueue(identity, id, canonicalSession(input.sessionID), {
          type: "trace",
          origin_function: input.tool,
          status,
          generate_feedback_with_llm: false,
          method_params: {
            cognee_capture_id: id,
            input: captureText(input.input),
          },
          method_return_value: captureText(input.status === "completed" ? input.result : input.error),
        } satisfies Entry)
      })
    }

    if (cfg.recall) {
      await ctx.session.hook("context", async (event) => {
        const identity = await resolveIdentity(event.sessionID)
        if (!identity) return
        const lastUser = [...event.messages].reverse().find((message) => requestMessageText(message))
        const query = requestMessageText(lastUser).trim()
        if (!query) return
        const signature = hash(query)
        const cached = recallCache.get(event.sessionID)
        if (cached && cached.identity === identity && cached.sig === signature) {
          if (cached.text) injectMemory(event as unknown as { messages: unknown[]; system: unknown[] }, cached.text)
          return
        }
        if (!cfg.recallEveryTurn && !INTENT_RE.test(query)) return
        const text = await recallFor(identity, query, event.sessionID)
        recallCache.set(event.sessionID, { sig: signature, text, identity })
        if (text) injectMemory(event as unknown as { messages: unknown[]; system: unknown[] }, text)
      })

      if (cfg.compactionRecall) {
        await ctx.session.hook("compaction", async (event) => {
          const identity = await resolveIdentity(event.sessionID)
          if (!identity) return
          const lastUser = [...event.messages].reverse().find((message) => requestMessageText(message))
          const query = requestMessageText(lastUser).trim()
          if (!query) return
          const text = await recallFor(identity, query, event.sessionID)
          if (text) {
            event.system.push({ type: "text", text } as never)
            if (cfg.compactionAnchor && cfg.capture) {
              const id = hash(`${event.sessionID}:compaction-anchor:${event.system.length}`)
              enqueue(identity, id, canonicalSession(event.sessionID), {
                type: "trace",
                origin_function: "opencode.compaction_anchor",
                status: "success",
                generate_feedback_with_llm: false,
                method_params: { cognee_capture_id: id, input: "compaction anchor" },
                method_return_value: captureText(text),
                node_set: nodeSets(),
              } satisfies Entry)
            }
          }
        })
      }
    }

    await ctx.tool.transform((editor) => {
      editor.namespace({ name: "cognee", description: "Long-term memory backed by Cognee" })
      editor.add({
        name: "memory_search",
        description:
          "Search the user's long-term memory for preferences, past decisions, project facts, and earlier work. Use when the user refers to earlier sessions or asks why a choice was made.",
        input: {
          type: "object",
          properties: { query: { type: "string", description: "What to search for" } },
          required: ["query"],
          additionalProperties: false,
        },
        execute: async (raw: unknown, context) => {
          const input = (raw ?? {}) as { query?: unknown }
          const query = typeof input.query === "string" ? input.query.trim() : ""
          if (!query) return { content: "query is required" }
          const identity = await resolveIdentity(context.sessionID)
          if (!identity) return { content: "No memory identity is bound to this session." }
          const hits = await clientFor(identity).recall(truncate(query, 2_000), cfg.recallTopK, cfg.recallSearchType)
          if (hits.length === 0) return { content: "No matching memories." }
          return { content: renderMemory(hits, cfg.maxInjectChars) }
        },
      })
      editor.add({
        name: "memory_remember",
        description: "Store a durable fact, preference, or decision in the user's long-term memory.",
        input: {
          type: "object",
          properties: { text: { type: "string", description: "The memory to store" } },
          required: ["text"],
          additionalProperties: false,
        },
        execute: async (raw: unknown, context) => {
          const input = (raw ?? {}) as { text?: unknown }
          const text = typeof input.text === "string" ? input.text.trim() : ""
          if (!text) return { content: "text is required" }
          const identity = await resolveIdentity(context.sessionID)
          if (!identity) return { content: "No memory identity is bound to this session." }
          await clientFor(identity).remember(captureText(text), nodeSets())
          return { content: "Stored." }
        },
      })
      editor.add({
        name: "memory_forget",
        description: "Delete one captured memory item by its Cognee data id (returned in memory status/provenance when available).",
        input: {
          type: "object",
          properties: { dataId: { type: "string", description: "Cognee data/item id" } },
          required: ["dataId"],
          additionalProperties: false,
        },
        execute: async (raw: unknown, context) => {
          const input = (raw ?? {}) as { dataId?: unknown }
          const dataId = typeof input.dataId === "string" ? input.dataId.trim() : ""
          if (!dataId) return { content: "dataId is required" }
          const identity = await resolveIdentity(context.sessionID)
          if (!identity) return { content: "No memory identity is bound to this session." }
          await clientFor(identity).forget(dataId)
          return { content: "Forgotten." }
        },
      })
      editor.add({
        name: "memory_status",
        description: "Show the bound memory identity, dataset, outbox backlog, and recall/capture settings.",
        input: { type: "object", properties: {}, additionalProperties: false },
        execute: async (_raw: unknown, context) => {
          const identity = await resolveIdentity(context.sessionID)
          if (!identity) return { content: "No memory identity is bound to this session." }
          const status = outboxFor(identity).status()
          return {
            content: safeJson({
              identity,
              dataset: safeDatasetName(identity, cfg.datasetPrefix),
              baseUrl: cfg.baseUrl,
              capture: cfg.capture,
              captureQa: cfg.captureQa,
              captureTrace: cfg.captureTrace,
              capturePrompt: cfg.capturePrompt,
              compactionAnchor: cfg.compactionAnchor,
              recall: cfg.recall,
              recallEveryTurn: cfg.recallEveryTurn,
              searchType: cfg.recallSearchType,
              compactionRecall: cfg.compactionRecall,
              project: currentProject(),
              outbox: status,
              outboxUnavailable: outboxFor(identity).unavailable,
            }),
          }
        },
      })
    })

    log(
      cfg,
      `ready: base=${cfg.baseUrl} users=${Object.keys(cfg.users).join(",") || "(none)"} capture=${cfg.capture} qa=${cfg.captureQa} trace=${cfg.captureTrace} recall=${cfg.recall} everyTurn=${cfg.recallEveryTurn}`,
    )
  },
}

export default plugin
