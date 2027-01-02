# cognee-memory

Cognee-backed long-term memory for coding harnesses. One shared core with two
thin host adapters: OpenCode v2 and DSH (`@linkseek/dsh-cognee-memory`). Per-user
dataset isolation is enforced by Cognee EBAC, not by application-side filtering.

Architecture and the DSH extension boundary: [`docs/architecture.md`](docs/architecture.md).

## What it does

| Component | Behavior |
|---|---|
| `session.context` | Recalls from the identity's private dataset every request (default; configurable) and injects a bounded, untrusted memory block. |
| `session.compaction` | Adds a memory anchor before context compaction. |
| `tool.execute.after` | Queues allowed tool traces after capture policy + redaction; sensitive paths never leave the process. |
| `experimental.idle` | Extracts completed QA pairs, queues them, flushes the durable outbox, and asks Cognee to improve the session graph. |
| tools | `memory_search`, `memory_remember`, `memory_forget`, `memory_status`; none accepts an identity/dataset argument. |

All captures go through a durable local outbox (atomic write, owner-token lock
with stale reclaim, idempotency, uncertain-replay reconciliation). Capture is
best-effort: every capture path is fail-open, because a `prompt` hook that throws
is flattened by OpenCode into an empty HTTP 500 with no visible reason
([opencode#55212](https://github.com/anomalyco/opencode/issues/55212)), which
takes the whole agent offline. Recall fails open. Identity is fail-closed and
never read from prompt text.

Identity is resolved from the session instruction entry `auth.user_id` (written by the
trusted gateway through `PUT /api/experimental/session/{id}/instructions/entries/auth.user_id`).
If no identity is bound, the plugin does **no** recall and **no** capture. It never reads a
user id from prompt text or tool input.

## Requirements

- OpenCode `2.3.0+` (v2 plugin API: `Plugin.define` + `ctx.session.hook`).
- Cognee `1.6.x` REST API with `REQUIRE_AUTHENTICATION=true` and
  `ENABLE_BACKEND_ACCESS_CONTROL=true`.
- One Cognee user per identity. The plugin logs in with that user's email/password and
  writes only to `u_<identity>`; cross-user reads are rejected by Cognee with 403.

## Install

**生产路径（推荐）**：由 `link-seek/docker-images` 构建 `opencode-tools` 镜像时按
`ARG OPENCODE_COGNEE_VERSION` 从本仓 git tag 拉 tarball，把
整个 `.opencode/plugins/cognee/` 目录烘进镜像（版本以该 ARG 为准，
`package.json` / git tag / 该 ARG 三处需同 PR 同步）。

**npm 通道当前不可用**：`publish.yml` 在 `npm whoami` 鉴权步持续失败，仓内无 Release。
下面的 `plugin add` 命令仅作历史参考，请勿在生产使用：

```bash
# 历史示例（版本已过期且通道未通）：opencode plugin add @linkseek/opencode-cognee@0.2.0
```

Then set the environment (Kubernetes Secret, never baked into the image):

```bash
COGNEE_BASE_URL=http://cognee.cognee-trial.svc.cluster.local:8001
COGNEE_USERS='{"xieyucheng":{"email":"xieyucheng@link-seek.dev","password":"..."},"yingxin":{"email":"yingxin@link-seek.dev","password":"..."}}'
# Optional single-user fallback. Only for local/single-user pods. In a shared instance
# leave this unset so a session without an identity entry fails closed.
# COGNEE_DEFAULT_USER=xieyucheng
# COGNEE_TOKEN=...            # static bearer token instead of login (single user only)
```

### Configuration

| Variable | Default | Meaning |
|---|---|---|
| `COGNEE_BASE_URL` | `http://cognee.cognee-trial.svc.cluster.local:8001` | Cognee REST base URL (no `/api` suffix). |
| `COGNEE_USERS` | `{}` | Direct-login credentials (single-user/local only). **Ignored with a warning in broker mode.** |
| `COGNEE_BROKER_URL` | empty | Token broker base URL. When set, pods hold only `COGNEE_BROKER_TOKEN`. |
| `COGNEE_BROKER_TOKEN` | empty | Per-identity broker token (broker binds it to one identity). |
| `COGNEE_DEFAULT_USER` | empty | Fallback identity when a session has no `auth.user_id` entry. Leave empty for multi-user. |
| `COGNEE_ALLOW_DEFAULT_IDENTITY` | `true` iff default user is set | Explicitly allow the fallback; set `0` in shared instances. |
| `COGNEE_IDENTITY_KEY` | `auth.user_id` | Instruction entry key carrying the SSO subject. |
| `COGNEE_DATASET_PREFIX` | `u_` | Private dataset prefix. |
| `COGNEE_CAPTURE` / `COGNEE_RECALL` | `true` | Enable capture / recall. |
| `COGNEE_CAPTURE_QA` / `COGNEE_CAPTURE_TRACE` | `true` | Enable completed QA / tool-trace capture. |
| `COGNEE_CAPTURE_TOOLS` / `COGNEE_CAPTURE_DENY_TOOLS` | `*` / empty | Tool allow/deny patterns (glob or `Tool(prefix:*)`). |
| `COGNEE_CAPTURE_DENY_PATHS` | built-in secret paths | Extra sensitive path globs. |
| `COGNEE_CAPTURE_REDACT` | `true` | Recursive redaction before truncation; a bad pattern disables capture (fail-closed). |
| `COGNEE_STATE_DIR` | `~/.local/share/opencode/cognee` | Outbox directory. Prefer a node-local path: on NFS the journal lock can be left behind by a killed process (the client silly-renames an unlinked-but-open `pid` file, so `rmdir` reports `ENOTEMPTY`). The lock reclaims such leftovers, but local disk avoids the failure mode entirely. |
| `COGNEE_OUTBOX_LOCK_TTL_MS` | `30000` | Reclaim budget for a journal lock still held by a *live* foreign process. Our own interrupted section reclaims after 2s, an ownerless directory after 10s, so this only bounds a hung foreign holder. |
| `COGNEE_SEARCH_TYPE` | `CHUNKS` | Cognee recall search type (e.g. `GRAPH_COMPLETION`). |
| `COGNEE_COMPACTION_RECALL` | `true` | Inject memory before context compaction. |
| `COGNEE_IMPROVE_ON_IDLE` | `true` | Run Cognee improve after a clean idle flush (5-minute per-session cooldown). |
| `COGNEE_PROJECT` | empty | Optional project node-set tag for writes/recall context. |
| `COGNEE_RECALL_TOP_K` | `8` | Chunks per recall. |
| `COGNEE_RECALL_EVERY_TURN` | `true` | Recall on every request; set `0` for first-turn + memory-intent only. |
| `COGNEE_IDLE_DEBOUNCE_MS` | `120000` | Minimum gap between captures in one session. |
| `COGNEE_IDLE_SETTLE_MS` | `300000` | DSH only: how long the agent must stay idle (and job-free) before a round is captured. |
| `COGNEE_MIN_TRANSCRIPT_CHARS` | `20` | Skip QA pairs shorter than this. |
| `COGNEE_MAX_CAPTURE_CHARS` | `8000` | Per-field capture budget. |
| `COGNEE_TIMEOUT_MS` | `15000` | Per-request timeout (remember/add uses 150s, recall 20s). |
| `COGNEE_MAX_INJECT_CHARS` | `4000` | Recall injection budget. |
| `COGNEE_MAX_TRANSCRIPT_CHARS` | `24000` | Transcript budget for distillation. |
| `COGNEE_DEBUG` | `false` | Verbose logs (never logs secrets). |

## Dataset / identity model

```
identity "xieyucheng" -> Cognee user xieyucheng@... -> dataset u_xieyucheng
identity "yingxin"    -> Cognee user yingxin@...    -> dataset u_yingxin
```

- A session's identity is read from `auth.user_id`; unknown identities fail closed.
- Dataset names are sanitized (`^[a-z0-9_-]`, max 64 chars) so an identity cannot escape its prefix.
- The plugin caches the dataset UUID per identity and always passes `datasetId` to
  remember/recall. Shared datasets (team/org) are intentionally not read in this version.
- The token broker (`deploy/token-broker.yaml`, `broker/token-broker.mjs`) maps an identity to a
  Cognee user and returns a cached JWT. **Use per-identity broker tokens** (`BROKER_TOKENS`
  JSON map `identity -> token`; each pod's Secret holds only its own): the broker rejects a
  token presented for any other identity, so a leaked pod token cannot mint another tenant's
  JWT. The legacy single `BROKER_TOKEN` still works but is deprecated. Direct `COGNEE_USERS`
  remains as a local/single-user fallback and is ignored (with a warning) in broker mode.

## Migration from opencode-mem

The migration script reads `projects/*.db` (table `memories`), filters soft-deleted rows,
preserves ids as HTML comments, scrubs credentials, batches documents, and records imported
ids in a state file so re-runs are idempotent.

```bash
node scripts/migrate-mem.mjs \
  --dir /path/to/opencode-mem \
  --identity xieyucheng \
  --base-url http://cognee.cognee-trial.svc.cluster.local:8001 \
  --email xieyucheng@link-seek.dev --password-env COGNEE_PW_XIE \
  --batch 40 --delay-ms 500 \
  --state ./migration-xieyucheng.json \
  --jsonl ./legacy-xieyucheng.jsonl
```

Use `--dry-run` first. `--profile-user <email|name>` selects which learned profile to
import; by default placeholder profiles (`unknown`/`anonymous`) are skipped. `--limit N`
imports only the first N memories for a smoke test.

Provision users and datasets before migrating:

```bash
node scripts/provision-users.mjs \
  --base-url http://cognee.cognee-trial.svc.cluster.local:8001 \
  --users-file ./cognee-users.json   # JSON map, 0600; never pass passwords on the CLI
```

## Development

```bash
npm install
npm test          # conformance fixtures + outbox + fake REST integration
npm run typecheck
```

Tests cover:
- 236 upstream conformance cases (capture policy, recall text, session id, dataset name)
- durable outbox restart / dedupe / ambiguous replay / stale-lock recovery
- identity isolation, fail-closed behavior, cross-identity 403
- QA + tool trace capture, compaction recall, every-turn recall, tools, redaction
- fake Cognee REST integration and env isolation (tests clear host `COGNEE_*` first)

## Notes / limits

- Recall defaults to every request, `CHUNKS`; `COGNEE_SEARCH_TYPE=GRAPH_COMPLETION` is available for graph answers (slower).
- QA/trace capture needs no model call; `improve` runs on idle after the outbox is clean.
- The outbox is single-writer per `baseUrl + identity + dataset`; do not run two writers with the same state dir on the same volume.
- The journal lock records `{pid, start}` (`/proc/self/stat` starttime) and reclaims dead, pid-reused (always pid 1 in a container), ownerless or aged locks; release never throws. Journal problems degrade capture instead of failing a turn.
- Keep `$HOME`/`opencode.db` off network/parallel filesystems where you can: upstream reports NFS boot-time event-loop blocks and SQLite lock storms ([opencode#76364](https://github.com/anomalyco/opencode/issues/76364), [opencode#56282](https://github.com/anomalyco/opencode/issues/56282)).
- Cognee must be the only writer to its data directory. Run the REST API as the sole writer and put the MCP server in API-proxy mode (`--api-url`) if both are needed.


## Kubernetes / image integration (link-seek)

The `opencode-tools` image bakes the plugin as a project-location file plugin:

```
/.opencode/plugins/cognee/index.ts
```

OpenCode scans the project `.opencode/plugins/` directory automatically; no `plugins`
package spec is written to `opencode.json`. This avoids the npm registry and OpenCode's
own npm cache (`~/.cache/opencode/npm`), which is required for package plugins.

Environment (from the pod Secret):

```
COGNEE_BASE_URL=http://cognee.cognee-trial.svc.cluster.local:8001
COGNEE_BROKER_URL=http://cognee-token-broker.cognee-trial.svc.cluster.local:8787
COGNEE_BROKER_TOKEN=<pod-scoped broker token>
COGNEE_ALLOW_DEFAULT_IDENTITY=0
COGNEE_IDLE_DEBOUNCE_MS=60000
COGNEE_CAPTURE_QA=true
COGNEE_CAPTURE_TRACE=true
COGNEE_RECALL_EVERY_TURN=true
COGNEE_COMPACTION_RECALL=true
COGNEE_STATE_DIR=/root/.local/share/opencode/cognee
```

Recall is injected **twice** for reliability: appended to `event.system` and inserted
as a transient user message in `event.messages`. This deployment's provider/model ignored
either channel alone but used the fact when both carried it.
The same query reuses the cached block across tool continuations (one recall API call
per turn). Each hit is reduced to its first fact sentence (text before the first `##`)
and clipped to 240 characters; otherwise legacy batch text makes the memory ambiguous.

Cognee side: `cognee-api` (REST, sole DB writer, port 8001) + `cognee-mcp` (API proxy,
port 8000, existing `/mcp` contract), one `cognee-data` PVC, EBAC/JWT/hashed API keys.
