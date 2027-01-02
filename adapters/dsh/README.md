# DSH adapter (`@linkseek/dsh-cognee-memory`)

DSH (DeepSeek Harness) loads plugins as Cordis packages from a profile. This
adapter reuses the shared core (`.opencode/plugins/cognee/`: REST client, durable
outbox, capture policy, recall trimming) and only implements the host seams:

| Seam | DSH surface | Behaviour |
| --- | --- | --- |
| Identity | `COGNEE_DSH_IDENTITY` (fallback `COGNEE_DEFAULT_USER`) | One DSH instance serves one human. No identity → memory disabled (fail closed). |
| Recall | `agent/pre-step` waterfall | Retrieves on every turn (or intent-only with `COGNEE_RECALL_EVERY_TURN=0`) and calls `agent.inject()`. Bounded by `COGNEE_MAX_INJECT_CHARS`. |
| Capture | `session/event` + `agent/status` | Buffers real `user/message` (`source.kind=user`; injected reminders/notices are ignored) + `assistant/message`. Captures once per quiet round: `agent/status=idle` and no pending `job/registered` for `COGNEE_IDLE_SETTLE_MS` (default 300s; new `running`/job cancels the window). Debounced by `COGNEE_IDLE_DEBOUNCE_MS`, content-hash deduplicated, 5-minute failure backoff. Tool calls become redacted traces only with `COGNEE_CAPTURE_TRACE=1` (off is recommended). |
| Tools | `ctx.tools.register()` | `memory_search`, `memory_remember`, `memory_forget`, `memory_status`. |
| Improve | after a quiescent capture | `client.improve(session)` only when `COGNEE_IMPROVE_ON_IDLE=1`, the outbox is clean (`pending=0`, `uncertain=0`), and the 5-minute per-session cooldown elapsed. |

Injected memory is labelled with the shared `长期记忆` header and
`source.kind = cognee-memory`, so capture never re-ingests its own recall.

## Build the bundle

```bash
node scripts/build-dsh-bundle.mjs
# → dist/dsh-plugin/package.json + adapters/dsh + .opencode/plugins/cognee
```

Node 24 type-strips the TypeScript sources; DSH and OpenCode share the exact
same core files, so a fix in the core ships to both harnesses.

## Install into a DSH profile

```bash
# profile dir: $DSH_HOME/profiles/<name>
cd "$DSH_HOME/profiles/<name>"
pnpm add file:/opt/dsh-cognee-memory
```

Then add the plugin to the profile's own patch layer so Cordis actually mounts
it (a plain dependency alone is not mounted):

```yaml
# cordis.patch.yml (profile layer)
- name: '@linkseek/dsh-cognee-memory'
  config: {}
```

Environment (Pod Secret, same names as the OpenCode deployment):

```text
COGNEE_DSH_IDENTITY=xieyucheng
COGNEE_BASE_URL=http://cognee.cognee-trial.svc.cluster.local:8001
COGNEE_BROKER_URL=http://cognee-token-broker.cognee-trial.svc.cluster.local:8787
COGNEE_BROKER_TOKEN=...
COGNEE_CAPTURE_MODE=add
COGNEE_RECALL_EVERY_TURN=1
COGNEE_CAPTURE_TRACE=false       # one memory per quiet round; no per-tool traces
COGNEE_IDLE_SETTLE_MS=300000     # quiet window before capture
```

## Verify

Local contract tests (fake Cognee + structural Cordis context):

```bash
node --test tests/dsh-adapter.test.mjs
```

Runtime smoke (real DSH instance): ask the agent one question, then check
`memory_status` / `memory_search` and the Cognee dataset for the identity.
