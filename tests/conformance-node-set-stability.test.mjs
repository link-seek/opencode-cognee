/**
 * node_set 稳定性契约（2027-01-02 线上事故回归）。
 *
 * 事故：插件的 nodeSets() 里塞了 `date:<today>`，而 cognee 把会话的 node_set
 * 首次写入即 pin 死（不同集合 → 409 SessionNodeSetConflictError）。跨零点的长会话
 * 于是永久 409，outbox 无限重试，记忆写入全部停摆。
 *
 * 这里锁两条：
 *  1. 捕获写入的 node_set 不含日期（时钟无关）；
 *  2. 服务端返回 409 时，客户端退化为「省略 node_set」再写一次——官方明确允许
 *     "later writes must repeat it or omit it"，所以存量已 pin 的会话不需要迁移。
 */
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { apply } from "../adapters/dsh/index.ts"
import { startFakeCognee } from "./fake-cognee.mjs"

function fakeCtx() {
  const handlers = new Map()
  return {
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
    tools: { register: () => () => {} },
    fire(event, ...args) {
      return Promise.all((handlers.get(event) ?? []).map((handler) => handler(...args)))
    },
  }
}

function dshEnv(port) {
  return {
    COGNEE_BASE_URL: `http://127.0.0.1:${port}`,
    COGNEE_USERS: JSON.stringify({ xieyucheng: { email: "xieyucheng@link-seek.dev", password: "pw" } }),
    COGNEE_DSH_IDENTITY: "xieyucheng",
    COGNEE_DEFAULT_USER: "",
    COGNEE_ALLOW_DEFAULT_IDENTITY: "0",
    COGNEE_STATE_DIR: mkdtempSync(join(tmpdir(), "cognee-nodeset-")),
    COGNEE_DEBUG: "0",
    COGNEE_MIN_TRANSCRIPT_CHARS: "0",
    COGNEE_IDLE_SETTLE_MS: "1",
    COGNEE_CAPTURE_QA: "1",
    COGNEE_CAPTURE_TRACE: "0",
  }
}

const user = (text, id = "m1") => ({ type: "user/message", data: { id, content: [{ type: "text", text }], source: { kind: "user" } } })
const assistant = (text) => ({ type: "assistant/message", data: { message: { content: [{ type: "text", text }] } } })
const turnEnd = { type: "turn/end", data: { turn: 1 } }

async function captureOne(ctx, sessionId) {
  await ctx.fire("session/event", { id: sessionId }, user("please remember that the gateway pins node_set"))
  await ctx.fire("session/event", { id: sessionId }, assistant("noted the pin semantics"))
  await ctx.fire("session/event", { id: sessionId }, turnEnd)
  await new Promise((resolve) => setTimeout(resolve, 200))
}

test("node_set is clock-invariant: no date tag in captured entries", async () => {
  const fake = await startFakeCognee()
  try {
    const ctx = fakeCtx()
    apply(ctx, { env: dshEnv(fake.port) })
    await captureOne(ctx, "sess-nodeset")
    const entry = fake.entries.find((item) => item.entry?.type === "qa")
    assert.ok(entry, "expected a captured QA entry")
    assert.deepEqual(entry.entry.node_set, ["episode"], "node_set must be stable, not date-tagged")
    assert.ok(!JSON.stringify(fake.entries).includes("date:"), "no date tag may leak into node_set")
  } finally {
    fake.server.close()
  }
})

test("409 pin conflict falls back to omitting node_set instead of failing the capture", async () => {
  const fake = await startFakeCognee()
  try {
    const ctx = fakeCtx()
    apply(ctx, { env: dshEnv(fake.port) })
    fake.rejectNextTaggedEntry() // 模拟「该会话已 pin 了别的 node_set」
    await captureOne(ctx, "sess-conflict")
    const entry = fake.entries.find((item) => item.entry?.type === "qa")
    assert.ok(entry, "capture must still land after the 409 fallback")
    assert.deepEqual(entry.entry.node_set, [], "fallback retry must omit the tags")
  } finally {
    fake.server.close()
  }
})
