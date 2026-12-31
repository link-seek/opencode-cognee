import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import {
  buildCapturePolicy,
  capturePolicyFromEnv,
  CapturePatternError,
  redactValue,
} from "../.opencode/plugins/cognee/capture-policy.ts"

const here = dirname(fileURLToPath(import.meta.url))
const table = JSON.parse(readFileSync(join(here, "fixtures/conformance/capture_policy_cases.json"), "utf8"))

function policyFor(env) {
  return buildCapturePolicy(capturePolicyFromEnv(env))
}

test("capture policy conformance: tool decisions", () => {
  let count = 0
  for (const c of table.tool_cases) {
    const policy = policyFor(c.env)
    if (c.expected === "error") {
      assert.notEqual(policy.error, "", c.note)
      assert.equal(policy.allowTool(c.tool, c.params), false, c.note)
    } else {
      assert.equal(policy.error, "", c.note)
      assert.equal(policy.allowTool(c.tool, c.params), c.expected, c.note)
      // OpenCode reports tool names verbatim; case-insensitive matching must not diverge.
      assert.equal(policy.allowTool(c.tool.toLowerCase(), c.params), c.expected, c.note)
    }
    count++
  }
  assert.equal(count, 112)
})

test("capture policy conformance: redaction", () => {
  let count = 0
  for (const c of table.redact_cases) {
    const policy = policyFor(c.env)
    if (c.error) {
      assert.throws(() => redactValue(c.input, policy), CapturePatternError, c.note)
    } else {
      assert.deepEqual(redactValue(c.input, policy), c.expected, c.note)
    }
    count++
  }
  assert.equal(count, 55)
})

test("capture policy: normal text survives and secret paths are dropped", () => {
  const policy = buildCapturePolicy({})
  assert.equal(policy.allowTool("Read", { file_path: "/repo/src/main.ts" }), true)
  assert.equal(policy.allowTool("Read", { file_path: "/repo/.env.production" }), false)
  assert.equal(policy.allowTool("bash", { command: "cat /home/u/.ssh/id_rsa" }), false)
})
