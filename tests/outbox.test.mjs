import { test } from "node:test"
import assert from "node:assert/strict"
import { spawn, spawnSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { Outbox, outboxHash } from "../.opencode/plugins/cognee/outbox.ts"

test("outbox: survives restart, deduplicates ids, and reconciles ambiguous writes", async () => {
  const root = mkdtempSync(join(tmpdir(), "cognee-outbox-"))
  try {
    let queue = new Outbox("scope", root)
    queue.enqueue("one", "session", { type: "qa", question: "token", answer: "api_key=super-secret", context: "marker" })
    assert.ok(!readFileSync(queue.file, "utf8").includes("super-secret"))

    let calls = 0
    await assert.rejects(
      queue.flush(async () => {
        calls++
        throw new Error("lost response")
      }, async () => false),
    )
    assert.equal(queue.status().uncertain, 1)

    queue = new Outbox("scope", root)
    queue.enqueue("one", "session", { type: "qa" })
    await queue.flush(async () => {
      calls++
    }, async () => false)
    assert.equal(calls, 1)
    assert.equal(queue.status().uncertain, 1)

    await queue.flush(async () => {
      calls++
    }, async () => true)
    assert.deepEqual(queue.status(), { pending: 0, uncertain: 0, saved: 1, blocked: 0 })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("outbox: definite authentication rejection can retry after credentials are fixed", async () => {
  const root = mkdtempSync(join(tmpdir(), "cognee-retry-"))
  try {
    const queue = new Outbox("scope", root)
    queue.enqueue("id", "s", { type: "qa", question: "q", answer: "a" })
    await assert.rejects(
      queue.flush(async () => {
        throw new Error("Cognee request failed (401)")
      }, async () => false),
    )
    assert.equal(queue.status().uncertain, 0)
    await queue.flush(async () => {}, async () => false)
    assert.equal(queue.status().saved, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("outbox: concurrent processes recover an abandoned lock without losing journal entries", async () => {
  const root = mkdtempSync(join(tmpdir(), "cognee-lock-"))
  const url = new URL("../.opencode/plugins/cognee/outbox.ts", import.meta.url).href
  try {
    const abandoned = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import {mkdirSync,writeFileSync} from 'node:fs';
      import {Outbox} from ${JSON.stringify(url)};
      const q=new Outbox('shared',${JSON.stringify(root)});
      mkdirSync(q.file+'.lock'); writeFileSync(q.file+'.lock/pid',String(process.pid));
    `])
    assert.equal(abandoned.status, 0)
    await Promise.all(["a", "b"].map((label) => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", `
        import {Outbox} from ${JSON.stringify(url)};
        const q=new Outbox('shared',${JSON.stringify(root)});
        for(let i=0;i<20;i++) {
          for(let attempt=0;;attempt++) {
            try {q.enqueue(${JSON.stringify(label)}+i,'s',{type:'qa',question:'q',answer:'a'});break;}
            catch(error) {if(attempt===200)throw error;await new Promise(r=>setTimeout(r,5));}
          }
        }
      `], { stdio: "pipe" })
      let stderr = ""
      child.stderr.on("data", (chunk) => { stderr += chunk })
      child.on("error", reject)
      child.on("exit", (code) => code === 0 ? resolve() : reject(new Error(stderr)))
    })))
    assert.equal(new Outbox("shared", root).status().pending, 40)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("outbox: namespace hash is stable and separated", () => {
  assert.equal(outboxHash("a"), outboxHash("a"))
  assert.notEqual(outboxHash("a"), outboxHash("b"))
})

test("outbox: ack removes the item and records it as seen", async () => {
  const root = mkdtempSync(join(tmpdir(), "cognee-ack-"))
  try {
    const queue = new Outbox("ack", root)
    queue.enqueue("x", "s", { type: "qa", question: "q", answer: "a" })
    await queue.flush(async () => {}, async () => false)
    assert.deepEqual(queue.status(), { pending: 0, uncertain: 0, saved: 1, blocked: 0 })
    queue.enqueue("x", "s", { type: "qa", question: "q", answer: "a" })
    assert.equal(queue.status().pending, 0)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("outbox: schemaVersion is added to legacy state", async () => {
  const root = mkdtempSync(join(tmpdir(), "cognee-schema-"))
  try {
    const queue = new Outbox("schema", root)
    queue.enqueue("x", "s", { type: "qa", question: "q", answer: "a" })
    const state = JSON.parse(readFileSync(queue.file, "utf8"))
    assert.equal(state.schemaVersion, 1)
    assert.equal(state.identity, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("outbox: transient uncertain item eventually retries instead of blocking forever", async () => {
  const root = mkdtempSync(join(tmpdir(), "cognee-transient-"))
  try {
    const queue = new Outbox("transient", root)
    queue.enqueue("id", "s", { type: "qa", question: "q", answer: "a" })
    let calls = 0
    await assert.rejects(queue.flush(async () => {
      calls++
      throw new Error("connect ECONNREFUSED")
    }, async () => false))
    assert.equal(queue.status().uncertain, 1)

    // Simulate the retry watcher reaching the item while the entry stays absent.
    // At the attempt limit the item is resent instead of blocking forever.
    for (let i = 0; i < 10 && queue.status().pending > 0; i++) {
      const state = JSON.parse(readFileSync(queue.file, "utf8"))
      if (!state.pending[0]) break
      state.pending[0].nextAttemptAt = 0
      writeFileSync(queue.file, JSON.stringify(state), { mode: 0o600 })
      await queue.flush(async () => { calls++ }, async () => false).catch(() => {})
    }
    assert.equal(queue.status().pending, 0)
    assert.equal(queue.status().saved, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("outbox: a poison entry no longer blocks the entries behind it", async () => {
  const root = mkdtempSync(join(tmpdir(), "cognee-poison-"))
  try {
    const queue = new Outbox("poison", root)
    queue.enqueue("bad", "s", { type: "qa", question: "q0", answer: "a0" })
    queue.enqueue("good1", "s", { type: "qa", question: "q1", answer: "a1" })
    queue.enqueue("good2", "s", { type: "qa", question: "q2", answer: "a2" })
    const sent = []
    await assert.rejects(
      queue.flush(
        async (item) => {
          if (item.id === "bad") throw new Error("Cognee POST /api/v1/remember/entry -> 400")
          sent.push(item.id)
        },
        async () => false,
      ),
    )
    assert.deepEqual(sent, ["good1", "good2"])
    assert.equal(queue.status().pending, 1)
    assert.equal(queue.status().saved, 2)
    assert.equal(queue.status().uncertain, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
