/**
 * DSH (DeepSeek Harness) adapter for the shared Cognee memory core.
 *
 * The core (Cognee client, durable outbox, capture policy, recall rendering,
 * dataset/session naming) lives in `.opencode/plugins/cognee/`. This file only
 * implements the HarnessAdapter seams for DSH:
 *
 *   - identity: one DSH instance serves one human, so the identity comes from
 *     `COGNEE_DSH_IDENTITY` / `COGNEE_DEFAULT_USER` (never from model text).
 *     A future multi-tenant DSH deployment maps session -> identity here.
 *   - recall: `agent/pre-step` waterfall -> retrieve -> `agent.inject()`
 *   - capture: `session/event` transcript buffer -> quiescent flush -> outbox
 *     (only when the agent is idle with no pending background jobs, debounced
 *     and content-deduplicated like OpenCode's `experimental.idle` hook)
 *   - tools: `ctx.tools.register()` with the same four memory tools
 *
 * Cordis plugin shape: `name`, `inject`, `apply(ctx)`. Node 24 type-strips
 * the shared .ts core inside this repo, but refuses to strip types under
 * `node_modules` — so the installable bundle is transpiled to plain JS by
 * `scripts/build-dsh-bundle.mjs`.
 */
import { CogneeClient, CogneeError, loadConfig } from "../../.opencode/plugins/cognee/index.ts"
import {
  cogneeSessionId,
  extractQAPairs,
  hash,
  qaMarker,
  renderMemory,
  safeDatasetName,
  truncate,
  type RecallHit,
} from "../../.opencode/plugins/cognee/lib.ts"
import { Outbox, pendingOutboxIdentities, type Entry } from "../../.opencode/plugins/cognee/outbox.ts"
import {
  buildCapturePolicy,
  isCogneeSelfReference,
  redactValue,
} from "../../.opencode/plugins/cognee/capture-policy.ts"
import { trimRecallText } from "../../.opencode/plugins/cognee/recall-text.ts"

/* ------------------------------------------------------------------ *
 * Minimal structural types for the DSH/Cordis seams we consume. They   *
 * mirror docs/subsystems/core.md ("agent/pre-step", "session/event")   *
 * and docs/cookbook/adding-a-tool.md.                                  *
 * ------------------------------------------------------------------ */

type ContentBlock = { type?: string; text?: string }
type DshUserMessage = { id?: string; content?: ContentBlock[]; source?: { kind?: string } }
type DshSessionEvent = { type: string; data?: unknown }
type DshSession = { id?: string; sessionId?: string }

type DshToolDefinition = {
  name: string
  description: string
  parameters: Record<string, unknown>
  /** DSH requires every tool to declare how its result is rendered. */
  output: {
    schema: Record<string, unknown>
    render: (args: Record<string, unknown>, value: unknown) => Array<{ type: "text"; text: string }>
    presentationMeta?: (args: Record<string, unknown>, value: unknown) => unknown
  }
  execute: (args: Record<string, unknown>, exec?: unknown) => Promise<unknown>
}

/** Every memory tool returns one canonical string; the registry renders it. */
const textOutput = {
  schema: { type: "string" },
  render: (_args: Record<string, unknown>, value: unknown) => [{ type: "text" as const, text: String(value ?? "") }],
}

type DshAgent = {
  id?: string
  sessionId?: string
  session?: DshSession
  inject?: (input: { content: ContentBlock[]; source: unknown }) => unknown
}

type DshContext = {
  on: (event: string, handler: (...args: any[]) => any) => () => void
  tools: { register: (definition: DshToolDefinition) => () => void }
  effect?: (run: () => (() => void) | void) => () => void
  logger?: { info?: (message: string) => void; warn?: (message: string) => void }
}

const RECALL_TIMEOUT_MS = 20_000
const RETRY_INTERVAL_MS = 30_000
/** Same backoff as the OpenCode adapter: a failed capture waits 5 minutes. */
const CAPTURE_FAIL_BACKOFF_MS = 300_000
/** A clean idle flush improves at most once per 5 minutes per session. */
const IMPROVE_COOLDOWN_MS = 5 * 60_000

const MEMORY_HEADER = "长期记忆"

function sessionIdOf(session: DshSession | undefined, fallback = ""): string {
  return String(session?.id ?? session?.sessionId ?? fallback)
}

function messageText(message: DshUserMessage | { content?: ContentBlock[] } | undefined): string {
  const blocks = message?.content
  if (!Array.isArray(blocks)) return ""
  return blocks
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text!.trim())
    .filter(Boolean)
    .join("\n")
}

/** Text blocks the adapter itself injected must never re-enter capture. */
function isInjectedMemory(message: DshUserMessage): boolean {
  if (message.source?.kind === "cognee-memory") return true
  return messageText(message).startsWith(MEMORY_HEADER)
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

export interface AdapterOptions {
  env?: NodeJS.ProcessEnv
  /** Forced identity, overriding config (tests and multi-instance deploys). */
  identity?: string
  log?: (message: string) => void
}

export const name = "cognee-memory"
export const inject = ["tools"]

export function apply(ctx: DshContext, options: AdapterOptions = {}) {
  const env = options.env ?? process.env
  const cfg = loadConfig(env)
  // stderr, never stdout: DSH `--json` streams its own protocol on stdout.
  const log = options.log ?? ((message: string) => console.error(`[cognee-dsh] ${message}`))

  if (cfg.brokerUrl && Object.keys(cfg.users).length > 0) {
    log("COGNEE_USERS is set but ignored in broker mode; keep passwords only in the broker Secret")
  }

  const identity = options.identity ?? env.COGNEE_DSH_IDENTITY ?? (cfg.allowDefaultIdentity ? cfg.defaultUser : "")
  if (!identity) {
    // Fail closed: no identity means no recall, no capture, and tools that
    // explain why. A DSH instance must be pinned to one identity.
    log("no identity configured (COGNEE_DSH_IDENTITY); memory disabled")
  } else if (!cfg.brokerUrl && !cfg.staticToken && !cfg.users[identity]) {
    log(`identity ${identity} has no Cognee credentials; memory disabled`)
  }

  const usable = Boolean(identity) && (Boolean(cfg.brokerUrl) || Boolean(cfg.staticToken) || Boolean(cfg.users[identity ?? ""]))
  const clients = new Map<string, CogneeClient>()
  const outboxes = new Map<string, Outbox>()
  const pumps = new Map<string, Promise<void>>()

  const policy = buildCapturePolicy({
    tools: cfg.captureTools,
    denyTools: cfg.captureDenyTools,
    denyPaths: cfg.captureDenyPaths,
    redact: cfg.captureRedact,
    redactPatterns: cfg.captureRedactPatterns,
  })
  if (policy.error) log(`capture disabled: ${policy.error}`)
  if (policy.redactError) log(`capture redaction disabled: ${policy.redactError}`)

  const clientFor = (who: string) => {
    let client = clients.get(who)
    if (!client) {
      client = new CogneeClient(cfg, who)
      clients.set(who, client)
    }
    return client
  }

  const outboxFor = (who: string) => {
    const key = `${cfg.baseUrl}|${who}|${safeDatasetName(who, cfg.datasetPrefix)}`
    let outbox = outboxes.get(key)
    if (!outbox) {
      outbox = new Outbox(key, cfg.stateDir || undefined, who)
      outboxes.set(key, outbox)
    }
    return outbox
  }

  const canonicalSession = (nativeId: string) => cogneeSessionId("dsh", nativeId || "unknown")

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

  // node_set 是会话级不可变分区键（cognee 首次带 tag 写入即 pin，之后不同集合 → 409）。
  // 不要放 `date:<today>` 这类每天会变的 tag：跨零点的会话会永久 409。
  const nodeSets = () => {
    const sets = ["episode"]
    if (cfg.project) sets.push(`project:${cfg.project}`)
    return sets
  }

  const pump = (who: string): Promise<void> => {
    const existing = pumps.get(who)
    if (existing) return existing
    const outbox = outboxFor(who)
    const run = outbox
      .flush(
        async (item) => {
          const client = clientFor(who)
          if (item.entry.type === "qa" || item.entry.type === "trace") {
            await client.entry(item.session, item.entry)
          } else if (item.entry.type === "episode") {
            const text = String(item.entry.text ?? "")
            if (text) await client.remember(text, nodeSets())
          }
        },
        async (item) => {
          if (item.entry.type !== "qa" && item.entry.type !== "trace") return false
          const marker = item.entry.type === "qa"
            ? String(item.entry.context ?? "")
            : String((item.entry.method_params as { cognee_capture_id?: unknown } | undefined)?.cognee_capture_id ?? "")
          if (!marker) return false
          return clientFor(who).hasEntry(item.session, marker)
        },
      )
      .catch((error) => {
        log(`outbox pump paused: ${String(error)}`)
      })
      .finally(() => {
        pumps.delete(who)
      })
    pumps.set(who, run)
    return run
  }

  const enqueue = (who: string, id: string, session: string, entry: Entry): boolean => {
    const added = outboxFor(who).enqueue(id, session, entry)
    if (added) void pump(who)
    return added
  }

  const retryTimer = setInterval(() => {
    if (!usable || !identity) return
    void pump(identity)
  }, RETRY_INTERVAL_MS)
  retryTimer.unref?.()

  if (usable && identity) {
    for (const who of pendingOutboxIdentities(cfg.stateDir || undefined)) {
      if (who === identity) void pump(who)
    }
  }

  const recallFor = async (query: string, nativeId: string): Promise<string> => {
    if (!usable || !identity || !cfg.recall || !query.trim()) return ""
    try {
      const hits: RecallHit[] = await Promise.race([
        clientFor(identity).recall(truncate(query, 2_000), cfg.recallTopK, cfg.recallSearchType),
        new Promise<RecallHit[]>((_, reject) =>
          setTimeout(() => reject(new CogneeError("recall timeout", 408, "")), RECALL_TIMEOUT_MS),
        ),
      ])
      if (!hits.length) return ""
      const cleaned = hits.map((hit) => {
        try {
          return trimRecallText(hit.text, truncate(query, 2_000), canonicalSession(nativeId)).context || hit.text
        } catch {
          return hit.text
        }
      })
      const text = renderMemory(cleaned.map((value) => ({ text: value })), cfg.maxInjectChars)
      log(`recall ${canonicalSession(nativeId)} hits=${hits.length}`)
      return text
    } catch (error) {
      log(`recall failed: ${String(error)}`)
      return ""
    }
  }

  /* ----------------------------- capture ----------------------------- */

  type Buffered = { role: "user" | "assistant"; text: string; id: string }
  const transcripts = new Map<string, Buffered[]>()
  // Quiescence bookkeeping, mirroring the OpenCode `experimental.idle` hook:
  // capture only when the agent is idle and no background job is pending.
  const agentStatus = new Map<string, "idle" | "running">()
  const pendingJobs = new Map<string, Set<string>>()
  const lastCapture = new Map<string, { hash: string; at: number }>()
  const lastImprove = new Map<string, number>()
  const captureFailAt = new Map<string, number>()
  const captureInflight = new Set<string>()
  const idleTimers = new Map<string, ReturnType<typeof setTimeout>>()

  const buffer = (nativeId: string) => {
    let list = transcripts.get(nativeId)
    if (!list) {
      list = []
      transcripts.set(nativeId, list)
    }
    return list
  }

  const jobsOf = (nativeId: string) => {
    let set = pendingJobs.get(nativeId)
    if (!set) {
      set = new Set()
      pendingJobs.set(nativeId, set)
    }
    return set
  }

  const isQuiescent = (nativeId: string) =>
    (agentStatus.get(nativeId) ?? "idle") === "idle" && (pendingJobs.get(nativeId)?.size ?? 0) === 0

  const cancelSettle = (nativeId: string) => {
    const timer = idleTimers.get(nativeId)
    if (timer) {
      clearTimeout(timer)
      idleTimers.delete(nativeId)
    }
  }

  /**
   * Schedule a capture once the round has stayed quiet for `idleSettleMs`
   * (Codex's "idle long enough" rule). New activity (a running agent or a new
   * background job) cancels the pending timer; the transcript buffer keeps
   * accumulating so the next quiet window captures the round as one memory.
   */
  const scheduleCapture = (nativeId: string) => {
    if (!usable || !identity || !cfg.capture) return
    if (!isQuiescent(nativeId)) {
      cancelSettle(nativeId)
      return
    }
    if (idleTimers.has(nativeId)) return
    const timer = setTimeout(() => {
      idleTimers.delete(nativeId)
      void maybeCapture(nativeId)
    }, cfg.idleSettleMs)
    timer.unref?.()
    idleTimers.set(nativeId, timer)
  }

  /**
   * Capture one memory round when the agent is quiescent.
   *
   * Mirrors the OpenCode `experimental.idle` design: no capture while the
   * agent runs or a background job is pending; `COGNEE_IDLE_DEBOUNCE_MS`
   * rate-limits captures; identical pairs are not re-captured; and `improve`
   * runs only after the outbox is clean, at most once per 5 minutes. A task
   * round therefore yields one capture, not one per tool call or per turn.
   */
  const maybeCapture = async (nativeId: string) => {
    if (!usable || !identity || !cfg.capture) return
    if (!isQuiescent(nativeId)) return
    const previous = lastCapture.get(nativeId)
    if (previous && Date.now() - previous.at < cfg.idleDebounceMs) {
      // Keep the buffered round for the next quiet window instead of
      // stranding it until the next event.
      scheduleCapture(nativeId)
      return
    }
    const failAt = captureFailAt.get(nativeId) ?? 0
    if (Date.now() - failAt < CAPTURE_FAIL_BACKOFF_MS) {
      scheduleCapture(nativeId)
      return
    }
    if (captureInflight.has(nativeId)) {
      scheduleCapture(nativeId)
      return
    }
    const messages = transcripts.get(nativeId) ?? []
    transcripts.delete(nativeId)
    if (messages.length === 0) return
    captureInflight.add(nativeId)
    try {
      const pairs = extractQAPairs(messages, cfg.maxTranscriptChars)
      if (!pairs.length) return
      const newHash = hash(JSON.stringify(pairs))
      if (previous?.hash === newHash) return
      let queued = 0
      for (const pair of pairs) {
        if (pair.question.length + pair.answer.length < cfg.minTranscriptChars) continue
        if (pair.question.startsWith(MEMORY_HEADER) || isCogneeSelfReference({ question: pair.question, answer: pair.answer })) continue
        const id = hash(`${nativeId}:qa:${pair.id ?? pair.question}`)
        if (
          enqueue(identity, id, canonicalSession(nativeId), {
            type: "qa",
            question: captureText(pair.question),
            answer: captureText(pair.answer),
            context: qaMarker(id),
            node_set: nodeSets(),
          } satisfies Entry)
        ) queued++
      }
      lastCapture.set(nativeId, { hash: newHash, at: Date.now() })
      if (queued > 0) log(`queued ${queued} QA pair(s) for ${identity}`)
      await pump(identity)
      const status = outboxFor(identity).status()
      if (cfg.improveOnIdle && status.pending === 0 && status.uncertain === 0) {
        const last = lastImprove.get(nativeId) ?? 0
        if (Date.now() - last > IMPROVE_COOLDOWN_MS) {
          lastImprove.set(nativeId, Date.now())
          await clientFor(identity).improve(canonicalSession(nativeId)).catch((error) => {
            log(`improve failed: ${String(error)}`)
          })
        }
      }
    } catch (error) {
      log(`capture failed: ${String(error)}`)
      captureFailAt.set(nativeId, Date.now())
    } finally {
      captureInflight.delete(nativeId)
    }
  }

  ctx.on("session/event", async (session: DshSession | undefined, event: DshSessionEvent, agent?: DshAgent) => {
    if (!usable || !cfg.capture) return
    const nativeId = sessionIdOf(session, agent?.sessionId ?? "")
    if (!nativeId) return
    if (event.type === "user/message") {
      const message = event.data as DshUserMessage
      if (isInjectedMemory(message)) return
      // DSH injects context (system reminders, notices, retry markers) as
      // user-role messages. Only a real user prompt is a memory question —
      // otherwise the last injected reminder would replace the actual ask.
      const kind = message.source?.kind
      if (kind !== undefined && kind !== "user") return
      const text = messageText(message)
      if (text) buffer(nativeId).push({ role: "user", text, id: String(message.id ?? `u-${buffer(nativeId).length}`) })
      return
    }
    if (event.type === "assistant/message") {
      const data = event.data as { message?: { content?: ContentBlock[] } }
      const text = messageText(data?.message)
      if (text) buffer(nativeId).push({ role: "assistant", text, id: `a-${buffer(nativeId).length}` })
      return
    }
    if (event.type === "tool/call" && cfg.captureTrace) {
      const data = event.data as { callId?: string; name?: string; arguments?: string }
      if (!data?.name || !policy.allowTool(data.name, data.arguments)) return
      const id = hash(`${nativeId}:tool:${data.callId ?? data.name}`)
      enqueue(identity, id, canonicalSession(nativeId), {
        type: "trace",
        origin_function: "dsh.tool",
        status: "success",
        generate_feedback_with_llm: false,
        method_params: { cognee_capture_id: id, input: captureText({ name: data.name, arguments: data.arguments }) },
        method_return_value: "",
        node_set: nodeSets(),
      } satisfies Entry)
      return
    }
    if (event.type === "job/registered") {
      const data = event.data as { jobId?: unknown }
      if (data?.jobId !== undefined) jobsOf(nativeId).add(String(data.jobId))
      cancelSettle(nativeId)
      return
    }
    if (event.type === "job/settled") {
      const data = event.data as { jobId?: unknown }
      if (data?.jobId !== undefined) jobsOf(nativeId).delete(String(data.jobId))
      // A settled job may be the last thing keeping the round non-quiescent.
      scheduleCapture(nativeId)
      return
    }
    if (event.type === "turn/end") {
      // Fallback trigger for hosts without `agent/status`; the quiescence
      // checks make this a no-op while background jobs are still running.
      scheduleCapture(nativeId)
      return
    }
  })

  ctx.on("agent/status", (payload: { agent?: DshAgent; status?: string }) => {
    const nativeId = sessionIdOf(payload?.agent?.session, payload?.agent?.sessionId ?? "")
    if (!nativeId) return
    if (payload?.status === "idle") {
      agentStatus.set(nativeId, "idle")
      scheduleCapture(nativeId)
    } else if (payload?.status === "running") {
      agentStatus.set(nativeId, "running")
      cancelSettle(nativeId)
    }
  })

  /* ------------------------------ recall ----------------------------- */

  const recallCache = new Map<string, { sig: string; text: string }>()
  const intentRe = /(上次|之前|以前|历史|记得|回忆|为什么|当初|当时|决定|结论|踩坑|教训|约定|规范|previous|last time|remember|earlier|decision|why did|what did we)/i

  function injectMemory(agent: DshAgent | undefined, text: string) {
    if (!agent?.inject) return
    try {
      agent.inject({ content: [{ type: "text", text }], source: { kind: "cognee-memory" } })
    } catch (error) {
      log(`inject failed: ${String(error)}`)
    }
  }

  ctx.on("agent/pre-step", async (payload: { agent?: DshAgent; messages?: DshUserMessage[] }, next: () => Promise<unknown>) => {
    if (!usable || !cfg.recall) return next()
    const lastUser = [...(payload.messages ?? [])].reverse().find((message) => messageText(message))
    // An injected memory block arrives as a new user message; recalling on it
    // would reinject and loop forever, so it never drives a recall.
    if (!lastUser || isInjectedMemory(lastUser)) return next()
    const query = messageText(lastUser).trim()
    if (!query) return next()
    const nativeId = String(payload.agent?.sessionId ?? "")
    const signature = hash(query)
    const cached = recallCache.get(nativeId)
    if (cached && cached.sig === signature) {
      if (cached.text) injectMemory(payload.agent, cached.text)
      return next()
    }
    if (!cfg.recallEveryTurn && !intentRe.test(query)) return next()
    const text = await recallFor(query, nativeId)
    recallCache.set(nativeId, { sig: signature, text })
    if (text) injectMemory(payload.agent, text)
    return next()
  })

  /* ------------------------------- tools ----------------------------- */

  const toolResult = (text: string) => text

  const statusText = async () => {
    if (!usable || !identity) {
      return JSON.stringify({ harness: "dsh", identity: null, enabled: false, reason: "no identity configured (COGNEE_DSH_IDENTITY)" }, null, 2)
    }
    return JSON.stringify(
      {
        harness: "dsh",
        identity,
        dataset: safeDatasetName(identity, cfg.datasetPrefix),
        baseUrl: cfg.baseUrl,
        capture: cfg.capture,
        captureQa: cfg.captureQa,
        captureTrace: cfg.captureTrace,
        recall: cfg.recall,
        recallEveryTurn: cfg.recallEveryTurn,
        improveOnIdle: cfg.improveOnIdle,
        project: cfg.project,
        outbox: outboxFor(identity).status(),
      },
      null,
      2,
    )
  }

  const definitions: DshToolDefinition[] = [
    {
      name: "memory_search",
      description: "Search this user's long-term memory (Cognee) for relevant past decisions, preferences and lessons.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "What to look up" },
          topK: { type: "number", description: "Max hits (default 6)" },
        },
        required: ["query"],
        additionalProperties: false,
      },
      output: textOutput,
      async execute(args) {
        if (!usable || !identity) return toolResult("memory is disabled: no identity configured")
        const query = String(args.query ?? "").trim()
        if (!query) return toolResult("query is required")
        const topK = Number(args.topK ?? cfg.recallTopK)
        const hits = await clientFor(identity).recall(query, Number.isFinite(topK) ? topK : cfg.recallTopK, cfg.recallSearchType)
        if (!hits.length) return toolResult("no matching memories")
        const text = hits
          .map((hit) => {
            try {
              return trimRecallText(hit.text, query, canonicalSession("memory_search")).context || hit.text
            } catch {
              return hit.text
            }
          })
          .join("\n---\n")
        return toolResult(truncate(text, cfg.maxInjectChars))
      },
    },
    {
      name: "memory_remember",
      description: "Persist one durable memory entry (decision, preference, correction) for this user.",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "Memory text, markdown allowed" },
          mode: { type: "string", enum: ["remember", "add"], description: "Cognee write mode" },
        },
        required: ["text"],
        additionalProperties: false,
      },
      output: textOutput,
      async execute(args) {
        if (!usable || !identity) return toolResult("memory is disabled: no identity configured")
        const text = captureText(String(args.text ?? "")).trim()
        if (!text) return toolResult("nothing to save")
        const mode = args.mode === "add" ? "add" : cfg.captureMode
        if (mode === "remember") await clientFor(identity).remember(text, nodeSets())
        else await clientFor(identity).add(text, nodeSets())
        return toolResult("saved")
      },
    },
    {
      name: "memory_forget",
      description: "Delete one captured memory item by its Cognee data id.",
      parameters: {
        type: "object",
        properties: { dataId: { type: "string", description: "Cognee data id (UUID)" } },
        required: ["dataId"],
        additionalProperties: false,
      },
      output: textOutput,
      async execute(args) {
        if (!usable || !identity) return toolResult("memory is disabled: no identity configured")
        await clientFor(identity).forget(String(args.dataId ?? "").trim())
        return toolResult("forgotten")
      },
    },
    {
      name: "memory_status",
      description: "Report the memory binding (identity, dataset), capture/recall flags and durable outbox counters.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      output: textOutput,
      async execute() {
        return toolResult(await statusText())
      },
    },
  ]

  for (const definition of definitions) ctx.tools.register(definition)

  log(`ready: harness=dsh identity=${identity || "(none)"} base=${cfg.baseUrl} capture=${cfg.capture} recall=${cfg.recall} everyTurn=${cfg.recallEveryTurn}`)

  const dispose = () => {
    clearInterval(retryTimer)
    transcripts.clear()
    recallCache.clear()
    agentStatus.clear()
    pendingJobs.clear()
    lastCapture.clear()
    lastImprove.clear()
    captureFailAt.clear()
    captureInflight.clear()
    for (const timer of idleTimers.values()) clearTimeout(timer)
    idleTimers.clear()
  }
  if (ctx.effect) ctx.effect(() => dispose)
  return dispose
}
