# ADR-0009: SQS Buffering and Capacity Strategy

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

The system must sustain **500+ unique completed PR reviews per rolling 7-day window** while absorbing webhook bursts (e.g., 50 PR events within 5 minutes) and staying comfortably inside GitHub API, OpenAI API, and AWS account rate limits.

## Decision

Buffer all eligible webhook jobs in an **Amazon SQS Standard Queue** with `ReviewDeadLetterQueue` (`maxReceiveCount: 5`), bounded SQS-to-Lambda `maxConcurrency` (`5`/`10`/`20` by environment), SQS `partialBatchResponse` reporting, and `sqsVisibilityTimeoutSeconds >= 6 * workerLambdaTimeoutSeconds` (`720s >= 6 * 120s`). Report weekly capacity strictly by distinct `(installationId, repositoryId, pullNumber)` keys separately from head-SHA revision jobs and duplicate deliveries.

## Alternatives Considered

- **Synchronous webhook-to-LLM processing:** Violates GitHub's webhook response deadline and drops bursts.
- **SQS FIFO Queue:** Adds unnecessary per-message-group head-of-line blocking when correctness already relies on DynamoDB conditional state transitions and fresh head-SHA verification.
- **Always-on worker containers:** Increases idle cost when event traffic is spiky.

## Consequences

- Short bursts accumulate harmlessly in `ReviewQueue` up to the configured `ReviewQueueAgeAlarm` threshold without overwhelming upstream providers.
- Delayed retries on `429` rate limits (`GITHUB_RATE_LIMITED`, `AI_PROVIDER_RATE_LIMITED`) retry failed batch items independently.

## Security Considerations

- Queue messages contain metadata references (`reviewId`, `repositoryFullName`, SHAs), never raw source code or access tokens, and are KMS-encrypted at rest with SSL-only transport policies.

## Reconsideration Triggers

- Measured weekly volume exceeds AWS Lambda regional concurrency or sustained 500+ PR/hour throughput demands dedicated worker pools or SQS Fair Queues / tenant-sharded queues.
