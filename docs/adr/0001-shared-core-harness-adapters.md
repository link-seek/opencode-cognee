# ADR 0001: One repository, shared memory core, harness adapters

Status: accepted (2026-12-31)

## Context

OpenCode is the production harness; DSH may become a second harness. The memory
domain (outbox, capture policy, recall trimming, identity isolation, Cognee
access) is identical; host APIs are not. Two repositories would duplicate the
hard part and drift.

## Decision

Keep one repository. Share the memory core through ports/adapters. Provide
independent entrypoints and artifacts per harness. Do not put DSH dependencies
into the OpenCode artifact.

## Consequences

- Bug fixes and conformance tests apply to both harnesses.
- DSH addition is an adapter + entrypoint + contract tests, not a fork.
- Release artifacts remain independently pinned; DSH can stay unimplemented.
- The repository may later split only if teams, release cadence, or licensing
  genuinely diverge.
