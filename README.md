# AI Code Review Bot

A serverless GitHub App that reviews pull requests, publishes evidence-based
findings through GitHub Checks and PR comments, and recommends focused
learning resources. Designed for 500+ PRs/week with an emphasis on review
signal over comment volume.

**Status: Phase 1 (engineering foundation) complete.** The repository builds,
lints, typechecks, and tests green; the review pipeline itself lands in
Phases 2–8. See [`03-project-roadmap.md`](03-project-roadmap.md).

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
needs `NODE_ENV`, `LOG_LEVEL`, `LOG_PRETTY`, and `PORT`; GitHub credentials
are introduced in Phase 2.

## What works today

- Webhook envelope: strict request validation, GitHub header checks, 1 MiB
  payload limit, fast `202` acknowledgement, structured logs (signature
  header never logged).
- Worker: SQS partial-batch handling so one poison message retries
  independently; job contract shared with the webhook via `@acrb/schemas`.
- Finding schema enforced at the boundary every published finding must cross:
  category, severity, confidence (0–1), repo-relative file path (no
  traversal), line range, explanation, evidence, recommendation.
- Strict per-repository config parsing (`.ai-review.yml`): unknown keys are
  rejected, documented defaults applied.
- Environment config validated at startup with all issues reported at once.

## What is not here yet (by design)

- GitHub App registration, JWT/installation-token authentication, webhook
  signature verification — Phase 2.
- Queue, idempotency keys, DynamoDB state, Terraform resources — Phase 3.
- Context builder, deterministic analyzers, AI review engine — Phases 4–6.
- Noise controls, Checks/annotation publishing, learning resources — Phases
  7–9. Only packages with current content exist; placeholder packages were
  deliberately not created.

## CI

GitHub Actions runs lint, format check, typecheck, build, and tests on Node
22 and 24, plus a dependency audit that fails on high/critical advisories
(`.github/workflows/ci.yml`).
