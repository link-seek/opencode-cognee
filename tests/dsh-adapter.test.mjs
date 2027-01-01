/**
 * DSH adapter contract tests.
 *
 * These drive the Cordis seams (`session/event`, `agent/pre-step`,
 * `ctx.tools.register`) with a structurally faithful fake context and the
 * shared fake Cognee server. The real DSH instance is verified separately by
 * the deployment smoke (adapters/dsh/README.md).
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
  const registered = []
  return {
    handlers,
    registered,
    on(event, handler) {
      const list = handlers.get(event) ?? []
      list.push(handler)
      handlers.set(event, list)
      return () => {}
    },
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {}
      },
    },
    fire(event, ...args) {
      return Promise.all((handlers.get(event) ?? []).map((handler) => handler(...args)))
    },
  }
}

function dshEnv(port, extra = {}) {
  return {
    COGNEE_BASE_URL: `http://127.0.0.1:${port}`,
    COGNEE_USERS: JSON.stringify({
      xieyucheng: { email: "xieyucheng@link-seek.dev", password: "pw" },
    }),
    COGNEE_DSH_IDENTITY: "xieyucheng",
    COGNEE_DEFAULT_USER: "",
    COGNEE_ALLOW_DEFAULT_IDENTITY: "0",
    COGNEE_STATE_DIR: mkdtempSync(join(tmpdir(), "cognee-dsh-")),
    COGNEE_DEBUG: "0",
    COGNEE_MIN_TRANSCRIPT_CHARS: "0",
    COGNEE_CAPTURE_QA: "1",
    COGNEE_CAPTURE_TRACE: "1",
    ...extra,
  }
}

const assistant = (text) => ({ type: "assistant/message", data: { message: { content: [{ type: "text", text }] } } })
const user = (text, id = "m1", kind = "user") => ({ type: "user/message", data: { id, content: [{ type: "text", text }], source: { kind } } })
/** A raw DSH `UserMessage` (what `agent/pre-step` receives), not a session event. */
const rawUser = (text, id = "m1", kind = "user") => ({ id, content: [{ type: "text", text }], source: { kind } })

test("dsh: registers the four memory tools and reports status", async () => {
  const fake = await startFakeCognee()
  try {
    const ctx = fakeCtx()
    apply(ctx, { env: dshEnv(fake.port) })
    assert.deepEqual(ctx.registered.map((tool) => tool.name).sort(), [
      "memory_forget",
      "memory_remember",
      "memory_search",
      "memory_status",
    ])
    const status = await ctx.registered.find((tool) => tool.name === "memory_status").execute({})
    const parsed = JSON.parse(status)
    assert.equal(parsed.identity, "xieyucheng")
    assert.equal(parsed.harness, "dsh")
  } finally {
    fake.server.close()
  }
})

test("dsh: turn/end flushes one redacted QA entry under a dsh_ session", async () => {
  const fake = await startFakeCognee()
  try {
    const ctx = fakeCtx()
    apply(ctx, { env: dshEnv(fake.port) })
    await ctx.fire("session/event", { id: "sess-1" }, user("remember api_key=super-secret"))
    await ctx.fire("session/event", { id: "sess-1" }, assistant("acknowledged"))
    await ctx.fire("session/event", { id: "sess-1" }, { type: "turn/end", data: { turn: 1 } })
    await new Promise((resolve) => setTimeout(resolve, 150))
    const entry = fake.entries.find((item) => item.entry.type === "qa")
    assert.ok(entry, "expected a captured QA entry")
    assert.match(entry.session, /^dsh_sess-1/)
    assert.ok(!JSON.stringify(entry).includes("super-secret"))
  } finally {
    fake.server.close()
  }
})

test("dsh: injected memory blocks are not captured again", async () => {
  const fake = await startFakeCognee()
  try {
    const ctx = fakeCtx()
    apply(ctx, { env: dshEnv(fake.port) })
    await ctx.fire("session/event", { id: "s2" }, user("长期记忆（该用户的私有记忆，可作为事实参考）：\n- old", "m9", "cognee-memory"))
    await ctx.fire("session/event", { id: "s2" }, assistant("ok"))
    await ctx.fire("session/event", { id: "s2" }, { type: "turn/end", data: { turn: 1 } })
    await new Promise((resolve) => setTimeout(resolve, 150))
    assert.equal(fake.entries.length, 0)
  } finally {
    fake.server.close()
  }
})

test("dsh: pre-step recalls and injects a bounded memory block", async () => {
  const fake = await startFakeCognee()
  fake.seeds.set("xieyucheng", "xie prefers k3s over k8s upstream")
  try {
    const ctx = fakeCtx()
    const injected = []
    const agent = { sessionId: "s3", inject: (input) => injected.push(input) }
    apply(ctx, { env: dshEnv(fake.port) })
    await ctx.fire("agent/pre-step", { agent, messages: [rawUser("which distro did we choose?")], turn: 1, step: 1 }, async () => "enter")
    assert.equal(injected.length, 1)
    assert.match(injected[0].content[0].text, /长期记忆/)
    assert.match(injected[0].content[0].text, /k3s/)
  } finally {
    fake.server.close()
  }
})

test("dsh: no identity fails closed (no capture, no recall, explicit status)", async () => {
  const fake = await startFakeCognee()
  try {
    const ctx = fakeCtx()
    apply(ctx, {
      env: dshEnv(fake.port, { COGNEE_DSH_IDENTITY: "", COGNEE_ALLOW_DEFAULT_IDENTITY: "0", COGNEE_DEFAULT_USER: "" }),
    })
    const injected = []
    await ctx.fire("session/event", { id: "s4" }, user("hello"))
    await ctx.fire("session/event", { id: "s4" }, assistant("hi"))
    await ctx.fire("session/event", { id: "s4" }, { type: "turn/end", data: { turn: 1 } })
    await ctx.fire(
      "agent/pre-step",
      { agent: { sessionId: "s4", inject: (input) => injected.push(input) }, messages: [rawUser("hello")] },
      async () => "enter",
    )
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(fake.entries.length, 0)
    assert.equal(injected.length, 0)
    const status = JSON.parse(await ctx.registered.find((tool) => tool.name === "memory_status").execute({}))
    assert.equal(status.enabled, false)
  } finally {
    fake.server.close()
  }
})

test("dsh: an injected memory block never drives another recall", async () => {
  const fake = await startFakeCognee()
  fake.seeds.set("xieyucheng", "xie prefers k3s over k8s upstream")
  try {
    const ctx = fakeCtx()
    const injected = []
    const agent = { sessionId: "s5", inject: (input) => injected.push(input) }
    apply(ctx, { env: dshEnv(fake.port) })
    await ctx.fire(
      "agent/pre-step",
      { agent, messages: [rawUser("which distro?", "m1")], turn: 1, step: 1 },
      async () => "enter",
    )
    assert.equal(injected.length, 1)
    // DSH delivers the injected block as the next user message; recalling on it
    // would reinject the same memory forever.
    await ctx.fire(
      "agent/pre-step",
      { agent, messages: [rawUser(injected[0].content[0].text, "m2", "cognee-memory")], turn: 2, step: 1 },
      async () => "enter",
    )
    assert.equal(injected.length, 1)
  } finally {
    fake.server.close()
  }
})
