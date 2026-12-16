# ADR-0008: Source-Data Retention and Privacy Controls

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

Installed open-source and private repositories trust the App with source code and diffs. Persisting raw source code or webhook payloads indefinitely increases breach blast radius and privacy exposure.

## Decision

Process source snippets and diffs in worker memory during execution, exclude secret-bearing paths (`.env`, `.pem`, `.key`) via `file-filter.ts`, redact credentials prior to prompts and logs (`src/shared/redaction.ts`), configure OpenAI Responses API with `store: false`, expire optional S3 temporary artifacts within 24 hours, and retain only metadata/idempotency records in DynamoDB (`DATA_RETENTION.md`).

## Alternatives Considered

- **Persistent source code mirror or vector store:** High storage cost, cross-tenant isolation risk, and complex deletion compliance obligations.
- **Logging raw prompts/responses to CloudWatch:** Risks exposing proprietary code or secrets inside observability logs.

## Consequences

- Uninstallation (`installation.deleted`) immediately blocks queued jobs (`CANCELLED`) without needing to purge a full source repository snapshot.
- Replays re-fetch fresh PR diffs from GitHub for the target head SHA rather than reading stale cached code.

## Security Considerations

- KMS encryption at rest is enforced for DynamoDB, SQS, S3, and Secrets Manager.
- Application logs emit only `correlation_id`, `review_id`, counts, timings, and redacted metadata.

## Reconsideration Triggers

- Future support for huge monorepo cross-file indexing or async container SAST tasks requiring short-lived encrypted object storage beyond 24 hours.
