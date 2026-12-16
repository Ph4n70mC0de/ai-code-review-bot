# Operations Runbook

> **Note:** Milestone A establishes this runbook skeleton matching Section 18.4 of [docs/IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md). Exact AWS CLI commands, CloudWatch dashboard links, and Lambda/CDK resource identifiers will be filled in as infrastructure and handlers are implemented in Milestones B–J.

## 1. GitHub App Private-Key Rotation

- **Trigger:** Scheduled rotation or suspected key compromise.
- **Procedure (TBD in Milestone B/C):** Generate new key in GitHub App settings, update AWS Secrets Manager version, verify token minting in staging/production, revoke old key in GitHub App settings.

## 2. Webhook-Secret Rotation and Redelivery Recovery

- **Trigger:** Scheduled rotation or signature failure spike.
- **Procedure (TBD in Milestone B/C):** Stage dual-secret or coordinated secret update in Secrets Manager, verify `202` responses on test deliveries, replay missed GitHub deliveries if needed.

## 3. Model-Provider Outage or Account Quota Exhaustion

- **Trigger:** Spike in `AI_PROVIDER_UNAVAILABLE` or `AI_PROVIDER_RATE_LIMITED` alarms.
- **Procedure (TBD in Milestone G/J):** Verify OpenAI status/quota, rely on deterministic-only `PARTIAL` completion fallback or bounded retry, adjust worker concurrency if throttled.

## 4. GitHub Primary / Secondary Rate Limiting

- **Trigger:** Spike in `GITHUB_RATE_LIMITED` (`403`/`429`) metrics.
- **Procedure (TBD in Milestone D/J):** Reduce worker concurrency/per-installation semaphore limits, verify `Retry-After` backoff behavior, inspect noisy installations.

## 5. DLQ Inspection and Safe Replay

- **Trigger:** Non-empty SQS Dead-Letter Queue alarm.
- **Procedure (TBD in Milestone B/E):** Inspect failed message metadata by `correlation_id` and `review_id`, verify PR head SHA is still current and installation is active, then replay selectively (never blindly redrive stale jobs).

## 6. Queue Backlog and Concurrency Adjustment

- **Trigger:** SQS oldest-message age alarm exceeds SLA threshold.
- **Procedure (TBD in Milestone B/J):** Check worker throttles, downstream provider limits, and outbox reconciler metrics before adjusting reserved concurrency or batch size.

## 7. Stale Check Run Cleanup

- **Trigger:** Check Run remains `in_progress` after a permanent failure or cancellation.
- **Procedure (TBD in Milestone I/J):** Locate job by `review_id`, confirm terminal state in DynamoDB, and finalize Check Run status with `neutral` or failure disclosure.

## 8. Installation Removal and Data Deletion

- **Trigger:** `installation.deleted` webhook or manual data deletion request.
- **Procedure (TBD in Milestone C/H):** Confirm installation marked inactive, verify queued jobs cancel cleanly, and purge retained repository records per [DATA_RETENTION.md](DATA_RETENTION.md).

## 9. Suspected Prompt-Injection or Data-Exposure Incident

- **Trigger:** Security alert, anomalous LLM output, or secret redaction failure.
- **Procedure (TBD in Milestone H):** Activate emergency kill switch (disable AI/inline publication), preserve redacted diagnostic logs by `correlation_id`, rotate affected credentials, and follow [SECURITY.md](../SECURITY.md).

## 10. Emergency Disable of AI Analysis or Inline Publication

- **Trigger:** High false-positive spike, runaway cost, or incident response.
- **Procedure (TBD in Milestone B/G):** Toggle environment/feature flags to disable LLM calls or inline PR comment publication while keeping deterministic Check Run or safe acknowledgement active.
