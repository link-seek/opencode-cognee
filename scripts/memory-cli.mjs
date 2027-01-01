#!/usr/bin/env node
/**
 * Operator CLI for the Cognee memory plugin.
 *
 * Offline commands read the durable outbox only:
 *   status, doctor, export, import
 *
 * Online commands talk to Cognee through the shared client (broker or user
 * credentials from the environment). They never mutate memories except
 * `forget`:
 *   search, timeline, digest, standup, forget, backup, capacity
 *
 * The plugin core is resolved from the repo checkout, the baked image path, or
 * COGNEE_PLUGIN_PATH so one script serves both.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const root = process.env.COGNEE_STATE_DIR || join(homedir(), ".local", "share", "opencode", "cognee")
const here = dirname(fileURLToPath(import.meta.url))

function states() {
  let names = []
  try {
    names = readdirSync(root).filter((name) => name.endsWith(".json"))
  } catch {
    return []
  }
  return names.map((name) => {
    const state = JSON.parse(readFileSync(join(root, name), "utf8"))
    return { file: join(root, name), state }
  })
}

function parseArgs(argv) {
  const positional = []
  const flags = new Map()
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]
    if (token.startsWith("--")) {
      const [key, inline] = token.slice(2).split("=", 2)
      if (inline !== undefined) flags.set(key, inline)
      else if (argv[i + 1] && !argv[i + 1].startsWith("--")) flags.set(key, argv[++i])
      else flags.set(key, "true")
    } else {
      positional.push(token)
    }
  }
  return { positional, flags }
}

async function loadCore() {
  const candidates = [
    process.env.COGNEE_PLUGIN_PATH,
    join(here, "..", ".opencode", "plugins", "cognee", "index.ts"),
    "/.opencode/plugins/cognee/index.ts",
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      const mod = await import(pathToFileURL(resolve(candidate)).href)
      if (typeof mod.loadConfig === "function" && typeof mod.CogneeClient === "function") return mod
    } catch {
      // try the next candidate
    }
  }
  throw new Error(`cannot locate the Cognee plugin core (set COGNEE_PLUGIN_PATH); tried ${candidates.join(", ")}`)
}

async function online(flags) {
  const { loadConfig, CogneeClient } = await loadCore()
  const cfg = loadConfig()
  const identity = flags.get("identity") || process.env.COGNEE_DEFAULT_USER || ""
  if (!identity) throw new Error("identity required: --identity <name> or COGNEE_DEFAULT_USER")
  const client = new CogneeClient(cfg, identity)
  return { client, identity, cfg }
}

async function datasetData(client, id) {
  const res = await client.request(`/api/v1/datasets/${id}/data`)
  const items = (await res.json()) || []
  return items
    .map((item) => ({
      id: item.id,
      createdAt: item.createdAt ?? item.externalMetadata?.effective_date ?? null,
      name: item.name ?? null,
      nodeSet: Array.isArray(item.externalMetadata?.node_set) ? item.externalMetadata.node_set : [],
      size: item.dataSize ?? null,
    }))
    .sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")))
}

const { positional, flags } = parseArgs(process.argv.slice(2))
const cmd = positional[0] || "status"

if (cmd === "status") {
  const rows = states().map(({ file, state }) => ({
    file,
    schemaVersion: state.schemaVersion ?? "legacy",
    identity: state.identity ?? null,
    pending: (state.pending || []).length,
    uncertain: (state.pending || []).filter((item) => item.uncertain).length,
    blocked: (state.pending || []).filter((item) => item.attempts >= 8).length,
    seen: (state.seen || []).length,
  }))
  console.log(JSON.stringify({ root, states: rows }, null, 2))
} else if (cmd === "doctor") {
  const rows = states()
  const result = {
    root,
    exists: rows.length > 0,
    schemaVersions: [...new Set(rows.map(({ state }) => state.schemaVersion ?? "legacy"))],
    identities: [...new Set(rows.map(({ state }) => state.identity).filter(Boolean))],
    baseUrl: process.env.COGNEE_BASE_URL || null,
    brokerConfigured: Boolean(process.env.COGNEE_BROKER_URL && process.env.COGNEE_BROKER_TOKEN),
    staticTokenConfigured: Boolean(process.env.COGNEE_TOKEN),
    usersConfigured: Boolean(process.env.COGNEE_USERS),
    pending: rows.reduce((sum, { state }) => sum + (state.pending || []).length, 0),
    uncertain: rows.reduce((sum, { state }) => sum + (state.pending || []).filter((item) => item.uncertain).length, 0),
    blocked: rows.reduce((sum, { state }) => sum + (state.pending || []).filter((item) => item.attempts >= 8).length, 0),
  }
  console.log(JSON.stringify(result, null, 2))
  if (!result.exists) process.exitCode = 2
} else if (cmd === "export") {
  for (const { state } of states()) {
    for (const item of state.pending || []) console.log(JSON.stringify({ file: state.identity, ...item }))
  }
} else if (cmd === "import") {
  const file = positional[1]
  const target = positional[2]
  if (!file || !target) {
    console.error("usage: memory-cli import <jsonl> <outbox-json>")
    process.exit(2)
  }
  const state = JSON.parse(readFileSync(target, "utf8"))
  const lines = readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
  state.pending ||= []
  state.seen ||= []
  let imported = 0
  for (const item of lines) {
    if (!state.pending.some((pending) => pending.id === item.id) && !state.seen.includes(item.id)) {
      state.pending.push({ id: item.id, session: item.session, entry: item.entry, attempts: 0, nextAttemptAt: 0 })
      imported++
    }
  }
  writeFileSync(target, JSON.stringify(state), { mode: 0o600 })
  console.log(JSON.stringify({ offered: lines.length, imported, target }))
} else if (cmd === "search") {
  const query = positional.slice(1).join(" ").trim()
  if (!query) {
    console.error("usage: memory-cli search <query> [--topk N] [--type CHUNKS]")
    process.exit(2)
  }
  const { client } = await online(flags)
  const hits = await client.recall(query, Number(flags.get("topk") ?? 8), flags.get("type") ?? "CHUNKS")
  console.log(JSON.stringify({ query, hits }, null, 2))
} else if (cmd === "timeline") {
  const { client, identity } = await online(flags)
  const id = await client.ensureDataset()
  const limit = Number(flags.get("limit") ?? 30)
  const rows = (await datasetData(client, id)).slice(-limit)
  console.log(JSON.stringify({ identity, dataset: id, count: rows.length, items: rows }, null, 2))
} else if (cmd === "digest" || cmd === "standup") {
  const { client, identity } = await online(flags)
  const id = await client.ensureDataset()
  const days = Number(flags.get("days") ?? 7)
  const since = new Date(Date.now() - days * 86_400_000).toISOString()
  const items = (await datasetData(client, id)).filter((item) => !item.createdAt || item.createdAt >= since)
  const groups = new Map()
  for (const item of items) {
    const day = String(item.createdAt ?? "unknown").slice(0, 10)
    const list = groups.get(day) ?? []
    list.push(item)
    groups.set(day, list)
  }
  const sections = [...groups.entries()]
    .sort()
    .map(([day, list]) => `## ${day} (${list.length})`)
    .join("\n")
  const header = cmd === "standup" ? `# Standup (${days}d, ${identity})` : `# Memory digest (${days}d, ${identity})`
  console.log(`${header}\n\n${sections || "_no captures in range_"}`)
  if (flags.get("query")) {
    const hits = await client.recall(String(flags.get("query")), 5)
    if (hits.length) {
      console.log(`\n## Focus: ${flags.get("query")}\n` + hits.map((hit) => `- ${hit.text.slice(0, 240)}`).join("\n"))
    }
  }
} else if (cmd === "forget") {
  const dataId = flags.get("data-id") || positional[1]
  if (!dataId) {
    console.error("usage: memory-cli forget --data-id <uuid>")
    process.exit(2)
  }
  const { client } = await online(flags)
  await client.forget(dataId)
  console.log(JSON.stringify({ forgotten: dataId }))
} else if (cmd === "backup") {
  const { client, identity } = await online(flags)
  const id = await client.ensureDataset()
  const dir = flags.get("dir") || "."
  mkdirSync(dir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, "-")
  const base = join(dir, `cognee-${identity}-${stamp}`)
  const res = await client.request(`/api/v1/activity/export/${id}`)
  const text = await res.text()
  writeFileSync(`${base}.md`, text, { mode: 0o600 })
  const items = await datasetData(client, id)
  writeFileSync(
    `${base}.json`,
    JSON.stringify({ identity, dataset: id, exportedAt: new Date().toISOString(), items }, null, 2),
    { mode: 0o600 },
  )
  console.log(JSON.stringify({ backup: `${base}.md`, metadata: `${base}.json`, items: items.length, bytes: text.length }))
} else if (cmd === "capacity") {
  const { client, identity } = await online(flags)
  const id = await client.ensureDataset()
  const threshold = Number(flags.get("threshold") ?? 5000)
  const items = await datasetData(client, id)
  const bytes = items.reduce((sum, item) => sum + (item.size ?? 0), 0)
  const over = items.length > threshold
  console.log(JSON.stringify({ identity, dataset: id, items: items.length, threshold, bytes, over }, null, 2))
  if (over) process.exitCode = 1
} else {
  console.error(
    "usage: memory-cli <status|doctor|export|import|search|timeline|digest|standup|forget|backup|capacity>",
  )
  process.exit(2)
}
