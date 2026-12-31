#!/usr/bin/env node
/* Offline operator CLI for the Cognee memory plugin. It reads the durable
 * outbox only; network checks are left to the running plugin/doctor endpoint. */
import { readdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { homedir } from "node:os"

const root = process.env.COGNEE_STATE_DIR || join(homedir(), ".local", "share", "opencode", "cognee")
const cmd = process.argv[2] || "status"

function states() {
  let names = []
  try { names = readdirSync(root).filter((name) => name.endsWith(".json")) } catch { return [] }
  return names.map((name) => {
    const state = JSON.parse(readFileSync(join(root, name), "utf8"))
    return { file: join(root, name), state }
  })
}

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
  }
  console.log(JSON.stringify(result, null, 2))
  if (!result.exists) process.exitCode = 2
} else if (cmd === "export") {
  for (const { state } of states()) {
    for (const item of state.pending || []) console.log(JSON.stringify({ file: state.identity, ...item }))
  }
} else if (cmd === "import") {
  const file = process.argv[3]
  if (!file) { console.error("usage: memory-cli import <jsonl> <outbox-json>"); process.exit(2) }
  const target = process.argv[4]
  if (!target) { console.error("usage: memory-cli import <jsonl> <outbox-json>"); process.exit(2) }
  const state = JSON.parse(readFileSync(target, "utf8"))
  const lines = readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line))
  for (const item of lines) {
    if (!state.pending.some((pending) => pending.id === item.id) && !(state.seen || []).includes(item.id)) {
      state.pending.push({ id: item.id, session: item.session, entry: item.entry, attempts: 0, nextAttemptAt: 0 })
    }
  }
  writeFileSync(target, JSON.stringify(state), { mode: 0o600 })
  console.log(JSON.stringify({ imported: lines.length, target }))
} else {
  console.error("usage: memory-cli <status|doctor|export|import>")
  process.exit(2)
}
