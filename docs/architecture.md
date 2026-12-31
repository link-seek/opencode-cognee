# Architecture (long-term)

## Goal

One repository, one memory domain core, two harness adapters (OpenCode now, DSH
later). Codex-level behaviour is the target for the core; harness differences stay
at the edge.

## Dependency direction

```
entries/opencode        entries/dsh (future, stub only)
        │                      │
        ▼                      ▼
    app services  ◄──── harness adapters
        │
        ▼
      ports  ◄────── adapters (Cognee REST, FileOutbox)
        │
        ▼
      core (pure functions; no I/O, no env)
```

Rules:

- `core` imports nothing from adapters/app and performs no I/O.
- `app` depends on ports only.
- `adapters` implement ports; they never import `app` or `core` policy logic beyond types.
- `entries` are composition roots; no business logic there.
- OpenCode/DSH-specific dependencies appear only in their entry/adapters, never in core.

## Modules

| Path | Responsibility |
|---|---|
| `core/lib.ts` | pure helpers: scrub, truncate, dataset/session names, QA extraction |
| `core/capture-policy.ts` | tool/path capture policy and recursive redaction (Apache-2.0 adaptation) |
| `core/recall-text.ts` | `only_context` template trimming (Apache-2.0 adaptation) |
| `ports/harness.ts` | `HarnessAdapter` contract and normalized host events |
| `ports/memory-backend.ts` | `MemoryBackend` port (Cognee or future backend) |
| `outbox.ts` | durable, atomic, idempotent capture journal |
| `adapters/cognee-rest.ts` (inside `index.ts` initially) | Cognee REST/auth/dataset/entries/recall/improve/forget |
| `app/recall` | query selection, cache, budget, injection decision |
| `app/capture` | QA/trace construction, redaction, enqueue |
| `app/tools` | `memory_search`, `memory_remember`, `memory_forget`, `memory_status` |
| `index.ts` | OpenCode composition root + OpenCode hooks/tools |

## Capture

- Every durable capture goes through `FileOutbox` (`COGNEE_STATE_DIR`, default
  `~/.local/share/opencode/cognee`).
- State is versioned (`schemaVersion`), files are mode 0600, writes are atomic.
- States: `pending → sending → uncertain → committed`; permanent 4xx goes back to
  `pending`, ambiguous results are reconciled before resend. No silent loss.
- QA pairs are extracted from session messages at idle and deduplicated by content
  hash; tool traces are captured from `tool.execute.after` under capture policy.
- Redaction happens before truncation; policy parse errors disable capture
  (fail-closed).

## Recall

- Default: every request recall (`COGNEE_RECALL_EVERY_TURN=true`), plus compaction
  recall (`COGNEE_COMPACTION_RECALL=true`).
- Recall is bounded (`COGNEE_TIMEOUT_MS`) and fail-open: timeout/5xx yields no
  memory, never a stalled turn.
- `only_context` output is trimmed by `recall-text` before injection; injection
  budget is `COGNEE_MAX_INJECT_CHARS`.
- Identity is fail-closed; unknown/missing identity never recalls or writes.

## Harness adapter

`ports/harness.ts` normalizes only five domains: identity, before-request recall,
capture events (user/assistant/tool), quiescent/improve trigger, and tool
registration. OpenCode implements them with its hook API; DSH will implement the
same contract using `ctx.on('session/event')`, `agent/pre-step`, `agent/status`
and `ctx.tools.register`. Capability flags let core degrade explicitly instead of
pretending support.

## State / data

- Cognee datasets remain `u_<identity>`; existing summaries and new QA/trace
  entries coexist.
- Outbox is per `baseUrl + identity + dataset`.
- Memory is not automatically deleted; `forget` requires a data id, `export/import`
  is an admin concern.

## Test strategy

- 236 upstream conformance cases (capture policy, recall text, session id, dataset
  name).
- Outbox durability/lock/reconciliation, pure core tests, fake HTTP adapter tests,
  OpenCode hook contract tests, real-Cognee smoke, two-instance E2E in CI.
- CI clears all `COGNEE_*` before tests (host pods carry real broker variables).
- Compatibility matrix: Node 22/24, current OpenCode plugin API, current Cognee
  API, plus one older Cognee version.

## DSH extension (not implemented yet)

Add `adapters/harness-dsh.ts` + `entries/dsh.ts`; do not rewrite core. DSH-only
dependencies stay in those files. The adapter contract tests must pass before the
DSH entry is published.
