# ADR-0003: DynamoDB Job State and Transactional Outbox

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

Webhook deliveries can be retried by GitHub (`X-GitHub-Delivery`), and a crash between writing a database record and publishing to SQS could silently drop an accepted review job.

## Decision

Use Amazon DynamoDB for delivery idempotency, review job state machine persistence, installation configuration, and a **transactional outbox** pattern:

- The webhook handler writes `delivery#{id}`, `review#{...}`, and `outbox#{...}` in a single DynamoDB transaction.
- A DynamoDB Stream dispatcher Lambda (backed by a scheduled reconciler) publishes outbox items to SQS Standard Queue.
- Conditional writes enforce valid job state transitions and publication idempotency.

## Alternatives Considered

- **Direct DynamoDB write + SQS send without outbox:** Risks partial failure where delivery is marked accepted but never queued.
- **PostgreSQL (RDS):** Adds VPC, connection-pooling, and always-on cost overhead unnecessary for key-value/partitioned MVP access patterns.
- **SQS FIFO Queue:** Unnecessary when correctness relies on conditional state transitions and fresh head-SHA verification rather than strict global ordering.

## Consequences

- At-least-once delivery from Stream/SQS is safe because downstream worker and publication steps are idempotent.
- Access patterns must be modeled around explicit partition/sort keys without table scans.

## Security Considerations

- Tenant isolation enforced via installation/repository-scoped keys and conditional writes.
- Short TTL on delivery records; no raw source code stored in DynamoDB.

## Reconsideration Triggers

- Complex relational analytics or ad-hoc cross-tenant reporting requirements post-MVP.
