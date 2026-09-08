# AI Code Review Bot

A serverless GitHub App that reviews pull requests, publishes evidence-based
findings through GitHub Checks and PR comments, and recommends focused
learning resources. Designed for 500+ PRs/week with an emphasis on review
signal over comment volume.

**Status: Phases 1-3 complete (foundation, GitHub App integration, async job pipeline); Phase 4-6 review engine in progress.** The repository builds,
lints, typechecks, and tests green (204 tests). See
[`03-project-roadmap.md`](03-project-roadmap.md) and
[`docs/github-app-setup.md`](docs/github-app-setup.md).

## Planning package

| File | Purpose |
|---|---|
| [`01-comprehensive-plan.md`](01-comprehensive-plan.md) | Full technical plan: architecture, security, AI review, data model, testing, observability, cost, delivery phases. |
| [`02-professional-project-prompt.md`](02-professional-project-prompt.md) | Single professional prompt suitable for handing to an engineer or coding agent. |
| [`03-project-roadmap.md`](03-project-roadmap.md) | Phase-by-phase roadmap, milestone checklist, editorial quality gate. |

## Repository layout

```text
apps/
  webhook/    Webhook receiver (Lambda handler + local dev server)
  worker/     Review worker (SQS batch handler)
packages/
  schemas/    Finding, severity, repository-config, job-message contracts
  config/     Validated environment configuration
  observability/  Structured logging with credential redaction
  github-client/  App JWT + installation tokens, API client, webhook signatures
infrastructure/
  terraform/  Skeleton (resources land in Phase 3)
  environments/  dev / staging / production tfvars
docs/
  architecture.md  Current architecture and decisions
  adr/             Architecture decision records
```

Tests are co-located as `*.test.ts` next to the code they cover.

## Getting started

Requires Node 22+.

```sh
npm install
npm run build      # typecheck + emit all workspaces
npm test           # vitest
npm run lint       # eslint
npm run verify     # lint + format check + typecheck + build + tests
npm run dev:webhook  # local webhook receiver on :8080
```

Copy `.env.example` to `.env` for local configuration. Local development only
needs `NODE_ENV`, `LOG_LEVEL`, `LOG_PRETTY`, and `PORT`; GitHub credentials (`GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY`, `GITHUB_WEBHOOK_SECRET`) are required once webhook handling is exercised.

## What works today

- Webhook envelope: strict request validation, GitHub header checks, 1 MiB
  payload limit, fast `202` acknowledgement, structured logs (signature
  header never logged).
- **Webhook signature verification**: when `GITHUB_WEBHOOK_SECRET` is
  configured, requests without a valid `x-hub-signature-256` (HMAC-SHA256,
  constant-time compare) are rejected with 401 before the payload is parsed
  as trusted input.
- **GitHub App authentication**: RS256 App JWTs signed with `node:crypto`
  (9-minute TTL, skew-tolerant `iat`), exchanged for short-lived installation
  tokens cached in memory and refreshed 5 minutes before expiry; a mid-flight
  401 retries exactly once with a fresh token.
- **GitHub API client** (`@acrb/github-client`): typed PR endpoints, versioned
  headers, mapped errors (401/403 rate limit with reset time/404/422), and an
  injectable fetch for tests.
- **Async job pipeline**: SQS queue with partial-batch handling so one poison
  message retries independently; job state machine
  (QUEUED/RUNNING/RETRYING/DEAD_LETTER) with in-memory and DynamoDB job
  stores; idempotency keys (`installation:repo:pr:head_sha`) shared with the
  webhook via `@acrb/schemas`.
- Finding schema enforced at the boundary every published finding must cross:
  category, severity, confidence (0-1), repo-relative file path (no
  traversal), line range, explanation, evidence, recommendation.
- Strict per-repository config parsing (`.ai-review.yml`): unknown keys are
  rejected, documented defaults applied.
- Environment config validated at startup with all issues reported at once,
  including `GITHUB_APP_ID`, `GITHUB_PRIVATE_KEY`, and `GITHUB_WEBHOOK_SECRET`.
- Review-engine packages, tested in isolation and not yet wired into the
  worker: unified-diff parser and context builder with relevance ranking and
  token-budget truncation; deterministic analyzers (secret scanner,
  dangerous-API patterns, patch parsing); policy engine (severity/confidence
  thresholds, fingerprint deduplication, overlap merging, comment caps,
  ignored paths); AI review engine (provider abstraction, structured output
  validation, injection-hardened system prompt); secret redaction utility.
## What is not here yet (by design)

- App registration itself is a manual GitHub-side step — documented in
  [`docs/github-app-setup.md`](docs/github-app-setup.md), not automatable from
  this repo.
- Terraform resources (queue, table, IAM definitions): code exists, infrastructure-as-code not yet applied.
- End-to-end review execution: context builder, diff loader, file classification, token
  estimation, deterministic analyzers (secret scanner, dangerous-API patterns, patch
  parser), policy engine (thresholds, deduplication, comment caps, ignored paths), and
  AI review engine (provider abstraction, structured output validation, injection-
  hardened prompts) exist as tested packages, but the worker does not yet wire them
  into a running review, and publishing (Checks/comments) is not built - Phases 4-8.
- Noise controls, Checks/annotation publishing, learning resources — Phases
  7–9. Only packages with current content exist; placeholder packages were
  deliberately not created.

## CI

GitHub Actions runs lint, format check, typecheck, build, and tests on Node
22 and 24, plus a dependency audit that fails on high/critical advisories
(`.github/workflows/ci.yml`).




