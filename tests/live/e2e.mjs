/* Live Cognee smoke test. Requires COGNEE_BASE_URL and either broker or user
 * credentials in the environment; skipped otherwise. Writes a unique QA entry
 * to a temporary dataset prefix and checks it is visible to the session API. */
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { loadConfig, CogneeClient } from "../../.opencode/plugins/cognee/index.ts"
import { cogneeSessionId } from "../../.opencode/plugins/cognee/lib.ts"

const base = process.env.COGNEE_BASE_URL
const broker = process.env.COGNEE_BROKER_URL && process.env.COGNEE_BROKER_TOKEN
const users = process.env.COGNEE_USERS
if (!base || (!broker && !users)) {
  console.log("SKIP: COGNEE_BASE_URL and broker/users credentials are required")
  process.exit(0)
}
/* Identity must exist in COGNEE_USERS; prefer an explicit COGNEE_TEST_IDENTITY
 * and otherwise use the first configured user so CI does not depend on a
 * hard-coded production identity. */
const identity = process.env.COGNEE_TEST_IDENTITY
  || Object.keys(JSON.parse(process.env.COGNEE_USERS || "{}"))[0]
  || "xieyucheng"
const suffix = randomUUID().slice(0, 8)
const cfg = loadConfig({
  ...process.env,
  COGNEE_BASE_URL: base,
  COGNEE_DATASET_PREFIX: `live_${suffix}_`,
  COGNEE_DEFAULT_USER: identity,
  COGNEE_ALLOW_DEFAULT_IDENTITY: "1",
  COGNEE_CAPTURE_QA: "0",
  COGNEE_CAPTURE_TRACE: "0",
})
const client = new CogneeClient(cfg, identity)
const session = cogneeSessionId("live", suffix)
const marker = `live-e2e:${suffix}`
const dataset = await client.ensureDataset()
let status = "FAIL"
try {
  await client.entry(session, { type: "qa", question: marker, answer: "ok", context: marker })
  assert.equal(await client.hasEntry(session, marker), true)
  status = "PASS"
} finally {
  // Never leave live-smoke datasets behind in the test tenant.
  const removed = await client.deleteDataset(dataset).catch(() => false)
  console.log(JSON.stringify({ status, dataset, session, marker, cleanup: removed ? "deleted" : "failed" }))
}
if (status !== "PASS") process.exitCode = 1
