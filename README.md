# AI Code Review Bot

Serverless GitHub App that automatically reviews pull requests, suggests actionable improvements, detects security vulnerabilities, and provides contextual learning resources. Designed to process **500+ pull requests per week** across open-source communities using an event-driven, queue-backed AWS architecture.

> **Status:** All Milestones A–J Complete — MVP Implementation & Verification Ready for Staging Deployment

## Confirmed MVP Architecture Decisions

- **Architecture:** Event-driven, serverless, queue-backed AWS stack (`API Gateway HTTP API` -> `Webhook Lambda` -> `DynamoDB Transactional Outbox` -> `Stream Dispatcher + Reconciler` -> `SQS/DLQ` -> `Review Worker Lambda`).
- **Initial LLM provider:** OpenAI (`Responses API` + `Structured Outputs`) behind a provider-neutral `ReviewProvider` interface, configured via `OPENAI_API_KEY` (Secrets Manager in deployed environments) and `OPENAI_MODEL`.
- **Target languages:** TypeScript / JavaScript and Python.
- **Deterministic static analysis:** Hybrid `StaticAnalyzer` combining an always-enabled `BuiltInAnalyzer` (with native TypeScript/JS and Python deterministic rules) and an optional `SemgrepAdapter` so local tests and standard CI run without requiring a Semgrep binary.
- **Untrusted code policy:** Pull-request code, diffs, commit messages, and documentation are treated strictly as untrusted data and are never executed in the MVP.

## Repository Layout

```text
ai-code-review-bot/
├── README.md
├── CONTRIBUTING.md
├── SECURITY.md
├── CHANGELOG.md
├── LICENSE
├── docs/
│   ├── IMPLEMENTATION_PLAN.md
│   ├── ARCHITECTURE.md
│   ├── OPERATIONS_RUNBOOK.md
│   ├── THREAT_MODEL.md
│   ├── DATA_RETENTION.md
│   └── adr/
├── infra/
│   ├── stacks/
│   └── config/
├── src/
│   ├── domain/
│   ├── application/
│   ├── adapters/
│   ├── handlers/
│   ├── prompts/
│   ├── schemas/
│   └── shared/
├── resources/
│   └── learning-catalogue/
├── tests/
│   ├── unit/
│   ├── integration/
│   ├── contract/
│   ├── e2e/
│   ├── security/
│   ├── evaluation/
│   ├── load/
│   └── fixtures/
└── scripts/
```

## Quickstart

Requires **Node.js >= 22** (see [.nvmrc](.nvmrc)).

```bash
npm ci
npm run check
```

Available scripts:

- `npm run format` / `npm run format:check` — Check or apply Prettier formatting.
- `npm run lint` — Run ESLint across TypeScript and configuration files.
- `npm run typecheck` — Run strict TypeScript type checking (`tsc --noEmit`).
- `npm test` / `npm run test:unit` / `npm run test:integration` / `npm run test:e2e` / `npm run test:eval` / `npm run test:load` / `npm run test:infra` / `npm run test:coverage` — Run Vitest test suites (set `E2E_LIVE=true` and `E2E_BASE_URL` for live deployed endpoint checks in `test:e2e`).
- `npm run release:check` — Run release-readiness security, parity, and configuration checks.
- `npm run smoke:endpoint -- --url <https://...>` — Run post-deploy health, signature rejection, and optional signed ping verification (`SMOKE_WEBHOOK_SECRET`).
- `npm run ops:replay-dlq` — Inspect, dry-run, or conditionally replay eligible messages from the Review DLQ (`scripts/replay-dlq.ts`).
- `npm run ops:cleanup-installation` — Audit or execute confirmed data deletion/TTL enforcement for uninstalled GitHub Apps (`scripts/cleanup-installation.ts`).
- `npm run build` — Compile `src/` into `dist/`.
- `npm run cdk:synth` — Build and synthesize the AWS CDK stack template.
- `npm run check` — Run formatting, lint, typecheck, tests, build, and CDK synthesis in sequence.

## Deployment

- Automated OIDC CI/CD workflow: [.github/workflows/deploy.yml](.github/workflows/deploy.yml) (auto-deploys staging on `main` push; manual-approval gate for `production` via `workflow_dispatch`).
- Full AWS, GitHub App, secret bootstrap, rollout, and rollback instructions: [docs/DEPLOYMENT_GUIDE.md](docs/DEPLOYMENT_GUIDE.md).

## Milestone Roadmap

- **Milestone A — Project foundation and CI:** Complete (docs, ADRs, TypeScript/ESLint/Prettier/Vitest tooling, `src/shared` error/logger/config primitives, GitHub Actions CI).
- **Milestone B — AWS CDK infrastructure and isolated IAM roles:** Complete (KMS encryption, DynamoDB + Streams + GSI1, transactional outbox dispatcher + EventBridge reconciler, SQS + DLQs, 24h-TTL S3 artifacts bucket, HTTP API, Secrets Manager entries, 4 isolated least-privilege IAM roles, CloudWatch alarms, and CDK assertion tests).
- **Milestone C — GitHub App webhook validation and delivery deduplication:** Complete (raw-body HMAC-SHA256 verification, base64/size guards, Zod webhook schemas, deterministic idempotency keys, DynamoDB transactional outbox, stream dispatcher, scheduled reconciler, installation lifecycle handling, and security/replay tests).
- **Milestone D — SQS job processing and DynamoDB state machine:** Complete (centralized `ReviewJob` state machine, bounded retry/backoff policy, conditional DynamoDB persistence + publication ledger + replay metadata, `ReviewWorkerService` with stale-SHA superseding and partial batch failure responses, and wired `review-worker.handler.ts`).
- **Milestone E — GitHub context adapter and diff mapping:** Complete (unified diff patch parser, file exclusion & secret-path policy, security-priority scoring, tenant-isolated installation token caching, GitHub rate-limit/error mapping, `OctokitGitHubClient` + contract tests, and bounded `PrContextService`).
- **Milestone F — Deterministic static analyzer foundation:** Complete (canonical `CandidateFinding` schema, 9 versioned native TypeScript/JS + Python + secret-redaction rules in `BuiltInStaticAnalyzer`, isolated optional `SemgrepAdapter`, `HybridStaticAnalyzer` overlap deduplication, and true/false-positive rule fixtures).
- **Milestone G — OpenAI review engine and prompt evaluation:** Complete (versioned trust-boundary prompt `1.0.0`, `<untrusted_pr_data>` escaping & secret redaction prompt builder, strict AI Zod + OpenAI Structured Outputs JSON schemas, `SecretsManagerOpenAiApiKeyProvider`, OpenAI Responses API adapter with `store: false`, `tools: []`, 1-shot schema repair & cost tracking, `AiReviewService` with partial fallback, prompt-injection security tests, and deterministic TS/Python PR evaluation suite).
- **Milestone H — Finding validator, deduplication, learning resources, and publication policy:** Complete (allowlist-verified `LearningResourceCatalogue` with 14 curated TS/JS/Python security & quality guides, HTML/Markdown output sanitizer, `validateCandidateFindings` with path/line/evidence verification, cross-source static+AI `deduplicateValidatedFindings`, `selectFindingsForPublication` with Section 9.3 confidence thresholds/caps, `FindingValidationService`, and security tests).
- **Milestone I — Check Run and Pull Request Review publishing:** Complete (Section 14.1–14.3 Check Run & consolidated `COMMENT` review formatters, `GitHubReviewPublisher` with HTTP 422 inline-location summary fallback, `DefaultReviewPipeline`, full production wiring in `src/handlers/review-worker.handler.ts`, and end-to-end pipeline integration tests via `npm run test:integration`).
- **Milestone J — Security hardening, load tests, cost controls, runbooks, and deployment readiness:** Complete (`ENABLE_AI_ANALYSIS` / `ENABLE_INLINE_PUBLICATION` emergency kill switches, `InstallationFairnessLimiter` & `CostBudgetTracker`, 520-unique-PR capacity + 50-PR burst load suite via `npm run test:load`, security hardening audit suite, `scripts/check-release-readiness.ts` via `npm run release:check`, completed operational runbooks in [docs/OPERATIONS_RUNBOOK.md](docs/OPERATIONS_RUNBOOK.md), and ADRs `0006`–`0010`).
