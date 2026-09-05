# Architecture

Status: Phase 2 (GitHub App integration) complete. This document describes
the architecture as it exists today and the contracts the remaining phases
build against. It is updated as components land.

## System overview

```text
GitHub pull_request webhook
        │
        ▼
apps/webhook   (Lambda behind API Gateway, Phase 3)
   verify signature (Phase 2) → validate → dedupe (Phase 3) → enqueue
        │
        ▼
SQS review queue (Phase 3) — retries, backoff, DLQ
        │
        ▼
apps/worker    (Lambda, Phase 3)
   context builder → deterministic analyzers → AI review engine
   → finding validation → Checks + PR comments (Phases 4–8)
```

## Current components

### `@acrb/schemas`

Domain contracts shared across the pipeline:

- `FindingSchema` — every published finding (from a deterministic analyzer or
  the AI engine) must validate against it: rule id, category, severity,
  confidence, repo-relative file path, line range, explanation, evidence,
  recommendation. Invalid findings are dropped before publication.
- Severity model (`critical` → `info`) with ordering helpers for threshold
  comparisons.
- `RepositoryConfigSchema` + `parseRepositoryConfig` — strict parsing of the
  optional per-repository `.ai-review.yml`. Unknown keys are rejected so a
  typo cannot silently disable a control.
- `JobMessageSchema` + `jobKey` — the webhook→worker queue contract and the
  `installation:repository:pr:head_sha` idempotency key.

### `@acrb/config`

Environment configuration loaded once at startup and validated with zod.
Invalid configuration fails fast with all issues reported, rather than
surfacing as runtime misbehavior. Extended per phase as integrations land.

### `@acrb/observability`

Structured JSON logging built on pino, with a credential-property redaction
denylist. Deployed environments log JSON to stdout; pretty-printing is a
local-development-only option.

### `@acrb/github-client`

GitHub App authentication and API access (Phase 2):

- `createAppJwt` — RS256 JWT signed with `node:crypto`; 9-minute TTL with a
  60-second `iat` backdate for clock skew, inside GitHub's 10-minute cap.
- `GitHubClient` — exchanges the JWT for a short-lived installation access
  token (cached in memory, refreshed 5 minutes before expiry, retried once on
  mid-flight 401), exposes typed PR endpoints, and maps error responses to a
  typed hierarchy including rate-limit resets.
- `verifyWebhookSignature` — HMAC-SHA256 with constant-time comparison.

ADR 0006 records why JWT logic is hand-rolled rather than a dependency.

### `apps/webhook`

Lambda-shaped handler for API Gateway proxy events: envelope validation,
GitHub header checks, payload size limit (1 MiB), JSON validation, structured
logging, fast `202` acknowledgement. Cryptographic signature verification
(Phase 2) and idempotent enqueueing (Phase 3) slot into this handler; the
`x-hub-signature-256` header is never logged.

### `apps/worker`

Lambda-shaped SQS handler using the partial batch response format so a single
poison message retries independently. `processJob` is the extension point for
the review pipeline stages (Phases 4–8).

## Deliberate decisions

- **Only packages with current content exist.** `github-client`,
  `review-domain`, `analyzers`, `ai-engine`, `policy`, and `resource-engine`
  are created in their owning phases rather than stubbed. An `apps/admin`
  surface is deferred until there is an administrative function worth
  building (v1 backlog).
- **The webhook returns 202, not 200.** Accepted-for-processing, matching the
  asynchronous model: the heavy work never happens in the webhook request.
- **Silence is a valid result.** The finding schema and downstream policy are
  designed so zero findings is a normal, publishable outcome (Phase 7).
- **Repository content is hostile.** Path traversal, oversized payloads, and
  malformed input are rejected at the schema layer now; sandboxing and
  prompt-injection defenses land in Phase 6.

## Conventions

- TypeScript 5 in strict mode, ESM (`NodeNext`) throughout; relative imports
  use `.js` extensions to match emitted output.
- npm workspaces; packages are scoped `@acrb/` and imported by root name only.
- Validation at every trust boundary with zod: env vars, HTTP envelopes, queue
  messages, model output, repository config.
- Tests are co-located as `*.test.ts` next to the code they cover and run with
  Vitest against sources (no build step required for tests).

## ADRs

- [0001 — Record architecture decisions](adr/0001-record-architecture-decisions.md)
- [0002 — npm workspaces with TypeScript ESM](adr/0002-npm-workspaces-typescript-esm.md)
- [0003 — zod for runtime validation](adr/0003-zod-for-runtime-validation.md)
- [0004 — pino for structured logging](adr/0004-pino-for-structured-logging.md)
- [0005 — Vitest, ESLint flat config, Prettier](adr/0005-vitest-eslint-prettier.md)
- [0006 — GitHub App authentication without auth dependencies](adr/0006-github-app-auth-without-auth-dependencies.md)
