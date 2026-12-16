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
- Milestone G AI review engine, versioned prompt, and evaluation suite:
  - Shared secret-redaction helper (`src/shared/redaction.ts`) reused cleanly across prompt building, scanners, and output normalization.
  - Versioned trust-boundary system prompt (`src/prompts/review-system.prompt.md`, `src/prompts/prompt-versions.ts`) and prompt builder (`src/application/review-orchestrator/prompt-builder.ts`) with `<untrusted_pr_data>` delimiter escaping and token-budget truncation.
  - Strict AI review Zod + OpenAI Structured Outputs JSON schemas (`src/schemas/ai-review.schema.ts`) and provider-neutral `ReviewProvider` port (`src/application/review-orchestrator/review-provider.port.ts`).
  - `SecretsManagerOpenAiApiKeyProvider` (`src/adapters/secrets/secrets-manager-openai-key.provider.ts`) and OpenAI Responses API adapter (`src/adapters/ai/openai-review.provider.ts`) with `store: false`, `tools: []`, bounded 1-shot schema repair, refusal handling, rate-limit/error mapping, and cost calculation.
  - `AiReviewService` (`src/application/review-orchestrator/ai-review.service.ts`) combining deterministic static analysis and AI review with partial fallback and redacted telemetry.
  - Adversarial prompt-injection tests (`tests/security/prompt-injection.test.ts`) and synthetic TS/Python evaluation benchmark (`tests/fixtures/evaluation/pr-evaluation-cases.json`, `tests/evaluation/evaluation-metrics.ts`, `tests/evaluation/review-evaluation.test.ts`, `npm run test:eval`).
- Milestone H finding validator, deduplication, curated learning resources, and publication policy:
  - Allowlist-validated learning resource schema (`src/schemas/learning-resource.schema.ts`), curated resource catalogue (`resources/learning-catalogue/catalogue.json`, `src/adapters/resources/default-catalogue.ts`), port (`src/application/review-orchestrator/resource-catalogue.port.ts`), and `CuratedLearningResourceCatalogue` matcher (`src/adapters/resources/curated-learning-resource.catalogue.ts`).
  - Safe GitHub Markdown/HTML output sanitizer (`src/domain/finding/output-sanitizer.ts`), finding path/line/evidence validator (`src/domain/finding/validator.ts`), and static+AI cross-source deduplicator (`src/domain/finding/deduplicator.ts`).
  - Publication selection policy (`src/domain/policies/publication-policy.ts`) enforcing Section 9.3 confidence thresholds, repository profile/category filters, inline comment caps, and Check Run conclusion mapping.
  - `FindingValidationService` (`src/application/review-orchestrator/finding-validation.service.ts`) with unit tests and adversarial finding-validation security tests (`tests/security/finding-validation-security.test.ts`).
- Milestone I GitHub Check Run and Pull Request Review publishing:
  - Check Run and inline review comment formatters (`src/application/publication/formatters.ts`) implementing Section 14.1–14.3 templates with payload size caps and partial-review disclosure.
  - `GitHubReviewPublisher` (`src/application/publication/github-review.publisher.ts`) publishing a Check Run and single consolidated `COMMENT` PR review with automatic HTTP 422 in-place Check Run fallback (`PARTIAL`).
  - `DefaultReviewPipeline` (`src/application/review-orchestrator/default-review.pipeline.ts`) and full production wiring in `src/handlers/review-worker.handler.ts` replacing the pending pipeline stub.
  - End-to-end pipeline integration tests (`tests/integration/review-pipeline.integration.test.ts`, `npm run test:integration`) covering inline/Check Run publication, SQS duplicate idempotency, clean PRs, mid-review stale head SHA superseding, OpenAI outages, and GitHub 422 fallback.
- Milestone J security hardening, capacity validation, cost controls, runbooks, and release readiness:
  - Operational kill-switch flags (`ENABLE_AI_ANALYSIS`, `ENABLE_INLINE_PUBLICATION`), `InstallationFairnessLimiter`, and rolling 7-day `CostBudgetTracker` (`src/domain/policies/operational-controls.ts`), wired through `AiReviewService`, `GitHubReviewPublisher`, `review-worker.handler.ts`, and `AiCodeReviewBotStack`.
  - Capacity & burst load suite (`tests/load/capacity-simulation.ts`, `tests/load/capacity.load.test.ts`, `npm run test:load`) demonstrating 500+ unique completed PRs (reporting head-SHA revisions and duplicate redeliveries separately), 50-PR burst per-installation fairness, and emergency kill switches.
  - Security hardening audit suite (`tests/security/security-hardening.test.ts`), automated release-readiness CLI (`scripts/check-release-readiness.ts`, `npm run release:check`), and CI pipeline gate (`.github/workflows/ci.yml`).
  - Completed all 10 AWS/GitHub operational procedures in `docs/OPERATIONS_RUNBOOK.md` and added ADRs `0006`–`0010` (`docs/adr/`).
- Release-readiness deployment automation and end-to-end verification:
  - Added post-deploy endpoint smoke check script (`scripts/smoke-check-endpoint.ts`, `npm run smoke:endpoint`) and TDD unit suite (`tests/unit/scripts/smoke-check-endpoint.test.ts`).
  - Added deterministic full-stack Section 16.4 E2E suite plus gated `E2E_LIVE=true` deployed endpoint check (`tests/e2e/e2e-harness.ts`, `tests/e2e/workflow.e2e.test.ts`, `npm run test:e2e`).
  - Added GitHub OIDC staging and manual-approval production CD workflow (`.github/workflows/deploy.yml`).
  - Added AWS/CDK setup, GitHub App provisioning, OIDC trust policy, rollout, and rollback documentation in `docs/DEPLOYMENT_GUIDE.md`.
- P1 operator DLQ replay, automated uninstall cleanup, and CloudWatch operational dashboard:
  - Added idempotent DLQ inspection, dry-run, and confirmed replay tooling (`src/application/operations/dlq-replay.service.ts`, `src/adapters/queue/sqs-dlq.adapter.ts`, `scripts/replay-dlq.ts`, `npm run ops:replay-dlq`) plus conditional `resetForOperatorReplay` on `DynamoDbReviewJobRepository`.
  - Added automated uninstall data cleanup & retention TTL workflow (`src/application/installation/uninstall-cleanup.service.ts`, `src/adapters/persistence/dynamodb-installation-cleanup.repository.ts`, `src/handlers/uninstall-cleanup.handler.ts`, `scripts/cleanup-installation.ts`, `npm run ops:cleanup-installation`) using DynamoDB `GSI2` zero-scan queries and immutable `INSTALLATION_CLEANUP_AUDIT` logs.
  - Updated `AiCodeReviewBotStack` (`infra/stacks/ai-code-review-bot-stack.ts`) with `GSI2`, isolated `UninstallCleanupFunction` (`UninstallCleanupLambdaRole`), and `OperationalDashboard` (`OperationalDashboardName` output).
  - Updated `docs/OPERATIONS_RUNBOOK.md` Procedures #5 and #8 plus dashboard documentation, with comprehensive unit, integration, and CDK assertion tests.
