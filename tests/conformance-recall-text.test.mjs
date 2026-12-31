import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import {
  capPassage,
  minimizeContext,
  passageSessionId,
  pruneEntities,
  pyLen,
  splitPassages,
  trimRecallText,
} from "../.opencode/plugins/cognee/recall-text.ts"

const here = dirname(fileURLToPath(import.meta.url))
const cases = JSON.parse(readFileSync(join(here, "fixtures/conformance/recall_text_cases.json"), "utf8"))
const ofKind = (kind) => cases.filter((c) => c.kind === kind)

test("recall text: all four case kinds are present", () => {
  assert.deepEqual(
    new Set(cases.map((c) => c.kind)),
    new Set(["trim", "cap_passage", "prune_entities", "split_passages"]),
  )
})

test("recall text: trim cases", () => {
  let count = 0
  for (const c of ofKind("trim")) {
    const result = trimRecallText(c.input_text, c.prompt ?? "", c.session_id ?? "", {
      passageChars: c.passage_chars,
      contextChars: c.context_chars,
    })
    assert.deepEqual(result, c.expected, c.name)
    count++
  }
  assert.ok(count > 0)
})

test("recall text: cap_passage cases", () => {
  for (const c of ofKind("cap_passage")) {
    assert.deepEqual({ text: capPassage(c.input_text, c.passage_chars ?? 0) }, c.expected, c.name)
  }
})

test("recall text: prune_entities cases", () => {
  for (const c of ofKind("prune_entities")) {
    assert.deepEqual(pruneEntities(c.input_text), c.expected, c.name)
  }
})

test("recall text: split_passages cases", () => {
  for (const c of ofKind("split_passages")) {
    const passages = splitPassages(c.input_text)
    assert.deepEqual({ passages, session_ids: passages.map(passageSessionId) }, c.expected, c.name)
  }
})

test("recall text: Python code-point length semantics", () => {
  assert.equal(pyLen("😀a"), 2)
  assert.equal(pyLen("\ud83d"), 1)
})

test("recall text: defaults apply when options are null", () => {
  const input = "The question is: `q`\nContext: `## Relevant passages\n" + "a".repeat(5000) + "`"
  const result = trimRecallText(input, "q", "")
  assert.equal(result.stats.parsed, true)
})

test("recall text: own session passage is dropped", () => {
  const own = "Session ID: open_claw_abc__2\n\nmine"
  const earlier = "Session ID: open_claw_abc\n\nbefore"
  const context = `## Relevant passages\n${own}\n---\n${earlier}`
  const { text, stats } = minimizeContext(context, "open_claw_abc__2", { passageChars: 0 })
  assert.equal(stats.passages_dropped, 1)
  assert.equal(text, `## Relevant passages\n${earlier}`)
})
