# Operations Runbook

This runbook documents production and staging procedures for the AWS serverless resources provisioned by [AiCodeReviewBotStack](../infra/stacks/ai-code-review-bot-stack.ts), corresponding to Section 18.4 of [IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md).

## Resource Inventory Reference

- **HTTP Ingress:** API Gateway HTTP API (`WebhookHttpApi`: `POST /webhooks/github`, `GET /health`)
- **Lambdas:** `WebhookFunction`, `OutboxDispatcherFunction`, `OutboxReconcilerFunction`, `StaticScannerFunction` (isolated, zero-credential role), `ReviewWorkerFunction`, `UninstallCleanupFunction`
- **Queues:** `ReviewQueue` (Standard SQS), `ReviewDeadLetterQueue` (`maxReceiveCount: 5`), `OutboxStreamDeadLetterQueue`
- **Database:** DynamoDB `ReviewJobsTable` (single table with `GSI1`, `GSI2`, and DynamoDB Streams)
- **Secrets Manager Entries:**
  - `GithubWebhookSecret` (referenced by `WebhookFunction` via `GITHUB_WEBHOOK_SECRET_ARN`)
  - `GithubAppPrivateKeySecret` (JSON `{ "appId": <id>, "privateKey": "<PEM>" }`, read by `ReviewWorkerFunction` via `GITHUB_APP_PRIVATE_KEY_SECRET_ARN`)
  - `OpenAiApiKeySecret` (raw key or `{ "apiKey": "<key>" }`, read by `ReviewWorkerFunction` via `OPENAI_API_KEY_SECRET_ARN`)

---

## 1. GitHub App Private-Key Rotation

- **Trigger:** Scheduled 90-day rotation or suspected key compromise.
- **Procedure:**
  1. In GitHub App settings, generate a new private key (keep the previous key temporarily active during rollover unless compromised).
  2. Update `GithubAppPrivateKeySecret` in AWS Secrets Manager with JSON `{ "appId": <APP_ID>, "privateKey": "<NEW_PEM>" }`.
  3. Note `SecretsManagerGitHubAppCredentialsProvider` caches secrets for up to 5 minutes (`DEFAULT_CACHE_TTL_MS = 300000`). Trigger a warm refresh if urgent by updating an innocuous Lambda environment variable or waiting 5 minutes.
  4. Verify a test Check Run succeeds on a staging/canary PR (`ReviewWorkerFunction` logs contain zero `GITHUB_PERMISSION_DENIED` errors).
  5. Revoke the old private key in GitHub App settings immediately after verification (or first step if compromised).

## 2. Webhook-Secret Rotation and Redelivery Recovery

- **Trigger:** Scheduled rotation or spike in `WebhookSignatureFailureAlarm`.
- **Procedure:**
  1. Generate a high-entropy webhook secret (`openssl rand -hex 32`).
  2. Update `GithubWebhookSecret` in AWS Secrets Manager and update the identical webhook secret in GitHub App settings together.
  3. Wait up to 5 minutes (or trigger `WebhookFunction` reload) for `SecretsManagerWebhookSecretProvider` cache TTL expiry.
  4. Verify GitHub App Advanced -> Recent Deliveries returns `200 OK` on a fresh `ping` delivery (and `202 Accepted` on eligible PR events).
  5. Redeliver any legitimate webhook events that received `401 Unauthorized` during cutover from the GitHub App Recent Deliveries tab; `WebhookIngestionService` enforces idempotency on `X-GitHub-Delivery` and `reviewId`.

## 3. Model-Provider Outage or Account Quota Exhaustion

- **Trigger:** Spike in `AI_PROVIDER_UNAVAILABLE` / `AI_PROVIDER_RATE_LIMITED` logs or elevated `WorkerErrorsAlarm`.
- **Procedure:**
  1. Check OpenAI status page and API quota/billing dashboard (`OpenAiApiKeySecret` account).
  2. Verify `AiReviewService` partial fallback behavior: on `AI_PROVIDER_UNAVAILABLE` (5xx/timeout) or `AI_OUTPUT_INVALID`, deterministic static analysis (`BuiltInStaticAnalyzer` + optional `SemgrepAdapter`) continues completing jobs as `PARTIAL` with `neutral` Check Runs disclosing `ai_provider_unavailable`.
  3. For sustained `AI_PROVIDER_RATE_LIMITED` (429), reduce `ReviewWorkerFunction` SQS event-source `maxConcurrency` (e.g., from `20` to `5`) in CDK `EnvironmentConfig` or temporarily activate Procedure #10 (`ENABLE_AI_ANALYSIS=false`).
  4. After OpenAI recovery, restore `ENABLE_AI_ANALYSIS=true` and normal `workerMaxConcurrency`, then selectively replay affected jobs via Procedure #5.

## 4. GitHub Primary / Secondary Rate Limiting

- **Trigger:** Elevated `GITHUB_RATE_LIMITED` (`403`/`429`) logs or delayed worker completion.
- **Procedure:**
  1. Query `ReviewWorkerFunction` structured CloudWatch Logs for `error_code = "GITHUB_RATE_LIMITED"` grouped by `installation_id`.
  2. Verify whether a single installation is generating burst PR storms; tighten `MAX_REVIEWS_PER_INSTALLATION_PER_HOUR` or reduce `workerMaxConcurrency` (`infra/config/environment.ts`).
  3. `OctokitGitHubClient` maps `Retry-After` and `X-RateLimit-Reset` into `AppError.retryAfterSeconds`; let SQS delayed retries drain the queue without manual intervention unless approaching `maxReceiveCount: 5`.

## 5. DLQ Inspection and Safe Replay

- **Trigger:** `ReviewDlqNotEmptyAlarm` or `OutboxStreamDlqNotEmptyAlarm` (`>= 1` visible message).
- **Procedure (`scripts/replay-dlq.ts` / `npm run ops:replay-dlq`):**
  1. **Inspect (read-only, releases visibility immediately):**
     ```bash
     REVIEW_DLQ_URL=<ReviewDlqUrl> REVIEW_QUEUE_URL=<ReviewQueueUrl> TABLE_NAME=<ReviewJobsTableName> \
       npm run ops:replay-dlq -- --mode inspect --max-messages 20
     ```
     Identify root cause (`lastErrorCode`) in CloudWatch Logs using `correlation_id` without logging source snippets or secrets.
  2. **Plan with dry-run:** Re-run with `--mode replay --dry-run` (default) and optional `--installation-id <id>` or `--review-id <reviewId>`. `DlqReplayService` automatically skips:
     - Inactive installations (`suspended` / `deleted`)
     - Reviews that already have a `PUBLICATION#v1` ledger record
     - Duplicate `reviewId` entries within the same batch
     - Non-replayable / terminal job states (`COMPLETED`, `CANCELLED`, `SUPERSEDED`, `SKIPPED`)
  3. **Execute controlled live replay after resolving root cause:**
     ```bash
     REVIEW_DLQ_URL=<ReviewDlqUrl> REVIEW_QUEUE_URL=<ReviewQueueUrl> TABLE_NAME=<ReviewJobsTableName> \
       npm run ops:replay-dlq -- --mode replay --max-messages 10 --replayed-by <operator> --reason "<incident-ticket-and-fix>" --confirm
     ```
     Pass `--purge-ineligible` only when explicitly discarding verified stale/published/uninstalled DLQ poison records. Live replay conditionally transitions eligible jobs (`FAILED_PERMANENT` / `FAILED_RETRYABLE` / `PARTIAL` / `QUEUED` -> `QUEUED`) with `replayMetadata` before calling `SendMessageCommand` and deleting from DLQ only after enqueue succeeds.

## 6. Queue Backlog and Concurrency Adjustment

- **Trigger:** `ReviewQueueAgeAlarm` exceeds SLA (`300s`).
- **Procedure:**
  1. Check AWS SQS `ApproximateAgeOfOldestMessage`, `ReviewWorkerFunction` `Throttles`, `Errors`, and `OutboxReconcilerFunction` logs.
  2. Confirm `sqsVisibilityTimeoutSeconds >= 6 * workerLambdaTimeoutSeconds` (enforced in `validateEnvironmentConfig` in `infra/config/environment.ts`).
  3. If no downstream throttling is present, raise `workerMaxConcurrency` in `infra/config/environment.ts` and deploy via CDK. If downstream providers are throttling, reduce concurrency or activate Procedure #10 temporarily.

## 7. Stale Check Run Cleanup

- **Trigger:** A GitHub Check Run remains `queued` or `in_progress` after a job reaches `CANCELLED`, `SKIPPED`, `SUPERSEDED`, or `FAILED_PERMANENT`.
- **Procedure:**
  1. Query `ReviewJobsTable` by `review_id` (`pk = <reviewId>`, `sk = JOB`) to confirm the job's terminal state and `lastErrorCode`.
  2. Using the App installation token, call `PATCH /repos/{owner}/{repo}/check-runs/{check_run_id}` (or post a completed `neutral` Check Run for `headSha` named `AI Code Review`) explaining that analysis was superseded or terminated cleanly without leaving contributors blocked on a pending check.

## 8. Installation Removal and Data Deletion

- **Trigger:** `installation.deleted` webhook delivery or manual repository data deletion request.
- **Automated Stream Cleanup (`UninstallCleanupFunction`):**
  1. `WebhookIngestionService` persists `status = deleted` on `pk = installation#<installationId>` (`entityType = INSTALLATION`).
  2. DynamoDB Streams invokes `UninstallCleanupFunction` (`src/handlers/uninstall-cleanup.handler.ts`) with stream filter (`entityType = INSTALLATION`, `status = deleted`).
  3. `UninstallCleanupService` queries `GSI2` (`gsi2pk = install-items#<installationId>`, zero table scans), immediately deletes `REPOSITORY_INSTALLATION` and `OUTBOX` records, conditionally cancels active `REVIEW_JOB` items (`status = CANCELLED`, `cancelReason = INSTALLATION_DELETED`), applies a bounded 30-day retention `ttl` across terminal jobs and publications, and writes an immutable `INSTALLATION_CLEANUP_AUDIT` entry (`pk = cleanup#<installationId>#<cleanupId>`).
- **Manual / Audit CLI (`scripts/cleanup-installation.ts` / `npm run ops:cleanup-installation`):**
  ```bash
  # Dry-run audit of all remaining installation records
  TABLE_NAME=<ReviewJobsTableName> npm run ops:cleanup-installation -- --installation-id <id> --dry-run

  # Confirmed cleanup for non-active installations (e.g., suspended/deleted retention enforcement)
  TABLE_NAME=<ReviewJobsTableName> npm run ops:cleanup-installation -- --installation-id <id> --retention-days 30 --initiated-by <operator> --reason "<ticket>" --confirm
  ```
  Verify zero retained S3 artifacts (`ArtifactsBucket` enforces 24-hour expiration) per [DATA_RETENTION.md](DATA_RETENTION.md).

## 9. Suspected Prompt-Injection or Data-Exposure Incident

- **Trigger:** Security alert, anomalous LLM output reaching validation rejection (`AI_OUTPUT_INVALID`), or suspected secret/credential leakage.
- **Procedure:**
  1. Activate Procedure #10 immediately (`ENABLE_AI_ANALYSIS=false` and, if needed, `ENABLE_INLINE_PUBLICATION=false`).
  2. Search CloudWatch Logs by `correlation_id` and `review_id` (all logger outputs pass `redactSensitiveData`; verify no plaintext credentials appear).
  3. If any repository or App credential is suspected exposed, execute Procedures #1 and #2 (or rotate `OpenAiApiKeySecret`) immediately and revoke affected installation tokens.
  4. Add failing regression test fixture under `tests/security/` before re-enabling AI analysis, and follow [SECURITY.md](../SECURITY.md).

## 10. Emergency Disable of AI Analysis or Inline Publication

- **Trigger:** High false-positive spike, runaway cost, weekly spend breach, or active security incident.
- **Procedure:**
  1. **Disable AI analysis (keeps deterministic static analysis Check Runs active):**
     ```bash
     aws lambda update-function-configuration \
       --function-name <ReviewWorkerFunctionName> \
       --environment "Variables={...,ENABLE_AI_ANALYSIS=false}"
     ```
     `AiReviewService` immediately switches to deterministic-only `PARTIAL` mode (`aiStatus: 'disabled_kill_switch'`, zero OpenAI API calls).
  2. **Disable inline PR review comments (keeps Check Run summaries active):**
     Set `ENABLE_INLINE_PUBLICATION=false` on `ReviewWorkerFunction`. `GitHubReviewPublisher` skips `createPullRequestReview` and publishes a Check Run noting `inline_publication_disabled_by_kill_switch`.
  3. **Tighten cost ceilings cleanly without code changes:**
     Update `MAX_COST_PER_REVIEW_USD` / `MAX_WEEKLY_BUDGET_USD` / `MAX_INSTALLATION_WEEKLY_BUDGET_USD` / `MAX_MODEL_CALLS_PER_REVIEW` / `MAX_REVIEWS_PER_INSTALLATION_PER_HOUR` environment variables on `ReviewWorkerFunction`, and sync permanent changes in `infra/` via CDK.

## 11. CloudWatch Operational Dashboard

- Every deployed CDK stack provisions `AiCodeReviewBot-<env>-Operations` (exported as `OperationalDashboardName` in stack outputs).
- Panels track:
  - **SQS Review Queue Depth & Backlog Age:** `ApproximateNumberOfMessagesVisible`, `ApproximateNumberOfMessagesNotVisible`, `ApproximateAgeOfOldestMessage`.
  - **Dead-Letter Queue Accumulation:** `ReviewDeadLetterQueue` and `OutboxStreamDeadLetterQueue` visible counts.
  - **Lambda Errors & Throttles:** across all 5 functions (`WebhookFunction`, `OutboxDispatcherFunction`, `OutboxReconcilerFunction`, `ReviewWorkerFunction`, `UninstallCleanupFunction`).
  - **Processing Latency:** p50 and p95 `Duration` for `WebhookFunction` and `ReviewWorkerFunction`.
  - **API Gateway Ingress Traffic & Errors:** request `Count`, `4xx`, `5xx`, and p95 `Latency`.
  - **Application Outcomes, Spend & Throughput (EMF):** `WebhookAccepted`, `WebhookDuplicate`, `WebhookSignatureFailure`, `ReviewJobCompleted`, `ReviewJobPartial`, `ReviewJobFailedPermanent`, `UniquePrReviewed`, `RevisionJobCompleted`, `AiEstimatedCostUsd`, `AiProviderError`, `AiProviderRateLimited`, `GitHubRateLimited`, `GitHubPermissionDenied`, `GitHubValidationRejected422`, `OutboxDeadLettered`, `FindingsPublished`, `FindingsInline`, `FindingsSuppressed`, `AiLatencyMs`, `ReviewDurationMs`, and `OutboxOldestAgeSeconds`.
  - **Distributed Tracing:** AWS X-Ray active tracing (`Tracing.ACTIVE`) is enabled on all 6 Lambda functions.
  - **Alerts Topic:** All CloudWatch alarms (including `OutboxPendingAgeAlarm` and `StaticScannerErrorsAlarm`) notify `AlertsTopicArn` (optionally subscribed via CDK `-c alertEmail=...`).
  - **Repository Configuration CLI:** Manage per-repository overrides (`FR-016`) via `npm run ops:repo-config -- --action <get|set|delete> --installation-id <id> --repository-id <id> --table-name <ReviewJobsTableName>`. Repositories may also supply `.ai-code-review.json` on their base branch to narrow scope/caps or opt out.
  - **Learning Catalogue Link Validator:** Check curated URL liveness and freshness via `npm run ops:validate-catalogue`.
  - **Maintainer Finding Feedback CLI:** Record quality labels (`valid`, `false_positive`, `noisy`, `helpful`) via `npm run ops:finding-feedback -- --review-id <id> --finding-id <id> --label <label> --recorded-by <user>`.
  - **Weekly Acceptance Report CLI (Sec. 19.4):** Generate rolling 7-day throughput, latency, cost, queue/DLQ, finding, and false-positive rate reports via `npm run ops:weekly-report -- --table-name <ReviewJobsTableName> [--queue-url <url>] [--dlq-url <url>]`.
