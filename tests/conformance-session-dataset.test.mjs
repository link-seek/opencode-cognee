import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { dirname, join } from "node:path"

import { sanitizeDatasetName, sanitizeNativeSessionId } from "../.opencode/plugins/cognee/lib.ts"

const here = dirname(fileURLToPath(import.meta.url))
const sessionCases = JSON.parse(readFileSync(join(here, "fixtures/conformance/session_id_cases.json"), "utf8"))
const datasetCases = JSON.parse(readFileSync(join(here, "fixtures/conformance/dataset_name_cases.json"), "utf8"))

test("session-id sanitization conformance", () => {
  for (const c of sessionCases) assert.equal(sanitizeNativeSessionId(c.input), c.expected, c.note)
  assert.equal(sessionCases.length, 14)
})

test("dataset-name sanitization conformance", () => {
  for (const c of datasetCases) assert.equal(sanitizeDatasetName(c.input, c.fallback), c.expected, c.note)
  assert.equal(datasetCases.length, 15)
})
