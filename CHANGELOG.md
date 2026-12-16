# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Milestone A project foundation and documentation (`README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `LICENSE`, `docs/IMPLEMENTATION_PLAN.md`, `docs/ARCHITECTURE.md`, `docs/DATA_RETENTION.md`, `docs/THREAT_MODEL.md`, `docs/OPERATIONS_RUNBOOK.md`, and ADRs `0001`–`0005`).
- Strict TypeScript, ESLint v9, Prettier, and Vitest configuration targeting Node.js >= 22.
- Shared core primitives in `src/shared/` with TDD unit tests:
  - Stable error taxonomy and external error sanitization (`errors.ts`).
  - Structured JSON logger with correlation ID generation and deep secret redaction (`logger.ts`).
  - Runtime non-secret base configuration loader validated by Zod (`config.ts`).
- GitHub Actions CI workflow (`.github/workflows/ci.yml`) and Dependabot configuration (`.github/dependabot.yml`).
- Milestone B AWS CDK infrastructure (`infra/config/environment.ts`, `infra/stacks/ai-code-review-bot-stack.ts`, `infra/app.ts`, `cdk.json`) with KMS encryption, DynamoDB + Streams + GSI1, SQS + DLQs, 24h-TTL S3 artifacts bucket, API Gateway HTTP API, Secrets Manager entries, 4 isolated least-privilege IAM roles, CloudWatch alarms, and CDK assertion tests.
- Milestone B Lambda handler entrypoints (`src/handlers/webhook.handler.ts`, `outbox-dispatcher.handler.ts`, `outbox-reconciler.handler.ts`, `review-worker.handler.ts`) and CI `cdk:synth` gate.
- Milestone C GitHub App webhook ingestion, delivery deduplication, and transactional outbox:
  - Deterministic idempotency keys (`src/domain/review/idempotency.ts`) and installation lifecycle types (`src/domain/installation/types.ts`).
  - Raw-body HMAC-SHA256 signature verification (`src/application/webhook/signature.ts`) and strict Zod webhook schemas (`src/schemas/webhook.schema.ts`).
  - `WebhookIngestionService`, `OutboxDispatcherService`, and `OutboxReconcilerService` in `src/application/webhook/`.
  - DynamoDB transactional outbox repository, SQS review queue publisher, and cached Secrets Manager webhook secret provider in `src/adapters/`.
  - Wired Lambda handlers (`webhook.handler.ts`, `outbox-dispatcher.handler.ts`, `outbox-reconciler.handler.ts`), `GSI1` Query permission for `WebhookLambdaRole`, and unit + security/replay tests.
- Milestone D SQS job processing and DynamoDB state machine:
  - Centralized `ReviewJob` state machine and domain types (`src/domain/review/state-machine.ts`, `src/domain/review/types.ts`).
  - Bounded exponential-backoff retry and failure classification policy (`src/domain/policies/retry-policy.ts`).
  - `ReviewWorkerService` orchestration with optimistic locking, installation eligibility checks, pre-analysis/pre-publication fresh head-SHA checks, publication idempotency, stage telemetry, and SQS partial batch failures (`src/application/review-orchestrator/`).
  - `DynamoDbReviewJobRepository` (`src/adapters/persistence/dynamodb-review-job.repository.ts`) and wired `src/handlers/review-worker.handler.ts` with unit tests.
- Milestone E GitHub context adapter and diff mapping:
  - Unified diff patch parser (`src/domain/review/diff-parser.ts`) and PR context domain contracts (`src/domain/review/context.types.ts`).
  - File exclusion, secret-path protection, path-traversal guards, TypeScript/JavaScript/Python detection, and security-priority scoring (`src/domain/policies/file-filter.ts`).
  - `GitHubClient` port (`src/application/review-orchestrator/github.port.ts`) and `PrContextService` (`src/application/review-orchestrator/pr-context.service.ts`) with budget enforcement and partial-review disclosure.
  - Secrets Manager GitHub App credentials provider, installation-scoped token cache, GitHub rate-limit/error mapper, and `OctokitGitHubClient` with recorded REST contract fixtures and tests.
- Milestone F deterministic static analyzer foundation:
  - Canonical `CandidateFinding` domain types (`src/domain/finding/types.ts`), deterministic `buildStableFindingId`, and Zod `CandidateFindingSchema` (`src/schemas/finding.schema.ts`).
  - `StaticAnalyzer` port (`src/application/review-orchestrator/scanner.port.ts`) distinguishing `completed`, `partial`, `unavailable`, and `failed`.
  - Always-enabled `BuiltInStaticAnalyzer` (`src/adapters/scanner/builtin-rules.ts`, `builtin-analyzer.ts`) for TypeScript/JavaScript, Python, and secret detection with strict redaction.
  - Optional credential-isolated `SemgrepAdapter` (`src/adapters/scanner/semgrep.adapter.ts`) and `HybridStaticAnalyzer` (`src/adapters/scanner/hybrid-static-analyzer.ts`) with Semgrep JSON fixtures and true/false-positive unit tests.
