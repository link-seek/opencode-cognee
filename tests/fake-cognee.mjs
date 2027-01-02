/* Shared fake Cognee REST server + config helper for adapter contract tests. */
import { createServer } from "node:http"
import { randomUUID } from "node:crypto"
import { loadConfig } from "../.opencode/plugins/cognee/index.ts"

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json" })
  res.end(JSON.stringify(body))
}

/**
 * Fake Cognee REST server with per-user datasets and EBAC-like ownership checks.
 * Users: xieyucheng / yingxin, password "pw".
 */
export function startFakeCognee() {
  const users = new Map([
    ["xieyucheng@link-seek.dev", { identity: "xieyucheng", password: "pw" }],
    ["yingxin@link-seek.dev", { identity: "yingxin", password: "pw" }],
  ])
  const tokens = new Map()
  const datasets = new Map() // id -> {name, owner}
  const memories = [] // {owner, datasetId, text}
  const entries = [] // {owner, session, entry}
  const calls = []
  const seeds = new Map() // owner -> text inserted into the first dataset created
  // 故障注入：下一次「带 node_set 的 entry」返回 409（模拟 pin 冲突），之后恢复正常。
  let rejectTaggedEntriesOnce = false

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://x")
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks)
    const auth = req.headers.authorization ?? ""
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : ""
    const who = tokens.get(token)
    calls.push({ method: req.method, path: url.pathname, who })

    if (req.method === "POST" && url.pathname === "/api/v1/auth/login") {
      const params = new URLSearchParams(body.toString())
      const user = users.get(params.get("username"))
      if (!user || params.get("password") !== user.password) return json(res, 400, { detail: "LOGIN_BAD_CREDENTIALS" })
      const t = `tok-${user.identity}-${randomUUID()}`
      tokens.set(t, user.identity)
      return json(res, 200, { access_token: t, token_type: "bearer" })
    }

    if (!who) return json(res, 401, { detail: "Authentication required" })

    if (req.method === "GET" && url.pathname === "/api/v1/datasets") {
      return json(
        res,
        200,
        [...datasets.entries()].filter(([, d]) => d.owner === who).map(([id, d]) => ({ id, name: d.name, ownerId: who })),
      )
    }

    if (req.method === "POST" && url.pathname === "/api/v1/datasets") {
      const { name } = JSON.parse(body.toString() || "{}")
      const id = randomUUID()
      datasets.set(id, { name, owner: who })
      if (seeds.has(who)) memories.push({ owner: who, datasetId: id, text: seeds.get(who) })
      return json(res, 200, { id, name, ownerId: who })
    }

    const datasetMatch = /^\/api\/v1\/datasets\/([^/]+)$/.exec(url.pathname)
    if (req.method === "DELETE" && datasetMatch) {
      const ds = datasets.get(datasetMatch[1])
      if (!ds) return json(res, 404, { detail: "NotFound" })
      if (ds.owner !== who) return json(res, 403, { detail: "PermissionDeniedError" })
      datasets.delete(datasetMatch[1])
      return json(res, 200, { deleted: true })
    }

    if (req.method === "POST" && url.pathname === "/api/v1/remember") {
      const text = body.toString()
      const datasetId = /name="datasetId"\r\n\r\n([^\r]+)/.exec(text)?.[1]
      const raw = /name="raw_data"\r\n\r\n([\s\S]*?)\r\n--/.exec(text)?.[1]
      const ds = datasets.get(datasetId)
      if (!ds || ds.owner !== who) return json(res, 403, { detail: "PermissionDeniedError" })
      memories.push({ owner: who, datasetId, text: raw ?? "" })
      return json(res, 200, { status: "running" })
    }

    if (req.method === "POST" && url.pathname === "/api/v1/remember/entry") {
      const payload = JSON.parse(body.toString() || "{}")
      const ds = datasets.get(payload.dataset_id)
      if (!ds || ds.owner !== who) return json(res, 403, { detail: "PermissionDeniedError" })
      // 可选故障注入：模拟「该会话已 pin 了另一个 node_set」，用于验证客户端 409 回退。
      const tagged = Array.isArray(payload.entry?.node_set) && payload.entry.node_set.length > 0
      if (tagged && rejectTaggedEntriesOnce) {
        rejectTaggedEntriesOnce = false
        return json(res, 409, {
          detail: "SessionNodeSetConflictError: A session's node_set cannot change once pinned",
        })
      }
      entries.push({ owner: who, session: payload.session_id, entry: payload.entry })
      return json(res, 200, { status: "session_stored", entry_id: randomUUID() })
    }

    if (req.method === "POST" && url.pathname === "/api/v1/improve") {
      return json(res, 200, { status: "running" })
    }

    if (req.method === "GET" && url.pathname.startsWith("/api/v1/sessions/")) {
      const session = decodeURIComponent(url.pathname.slice("/api/v1/sessions/".length))
      return json(res, 200, entries.filter((e) => e.session === session && e.owner === who))
    }

    if (req.method === "POST" && url.pathname === "/api/v1/forget") {
      return json(res, 200, { status: "forgotten" })
    }

    if (req.method === "POST" && url.pathname === "/api/v1/recall") {
      const payload = JSON.parse(body.toString() || "{}")
      // Test hook: deterministic ACL denial independent of dataset state.
      if (payload.query === "forbidden") return json(res, 403, { detail: "PermissionDeniedError: [read]" })
      const ids = payload.datasetIds ?? []
      for (const id of ids) {
        const ds = datasets.get(id)
        if (!ds || ds.owner !== who) return json(res, 403, { detail: "PermissionDeniedError: [read]" })
      }
      const hits = memories
        .filter((m) => ids.includes(m.datasetId))
        .map((m) => ({ kind: "chunk", text: m.text, dataset_id: m.datasetId, source: "graph" }))
      return json(res, 200, hits)
    }

    return json(res, 404, { detail: "not found" })
  })

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({
        server,
        port: server.address().port,
        calls,
        datasets,
        memories,
        entries,
        seeds,
        tokens,
        /** 让下一次「带 node_set」的 /remember/entry 返回 409（模拟 pin 冲突）。 */
        rejectNextTaggedEntry() {
          rejectTaggedEntriesOnce = true
        },
      })
    })
  })
}

export function cfgFor(port, extra = {}) {
  return loadConfig({
    COGNEE_BASE_URL: `http://127.0.0.1:${port}`,
    COGNEE_USERS: JSON.stringify({
      xieyucheng: { email: "xieyucheng@link-seek.dev", password: "pw" },
      yingxin: { email: "yingxin@link-seek.dev", password: "pw" },
    }),
    COGNEE_DEFAULT_USER: "",
    COGNEE_ALLOW_DEFAULT_IDENTITY: "0",
    COGNEE_DEBUG: "0",
    ...extra,
  })
}
