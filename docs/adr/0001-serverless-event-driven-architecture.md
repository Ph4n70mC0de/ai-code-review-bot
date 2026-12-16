# ADR-0001: Serverless Event-Driven Architecture on AWS

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

The AI Code Review Bot must acknowledge GitHub webhook deliveries rapidly (within GitHub's webhook timeout window) while absorbing bursty pull-request traffic and targeting 500+ completed PR reviews per week across open-source communities.

## Decision

Adopt an event-driven, queue-backed serverless architecture on AWS using API Gateway HTTP API, AWS Lambda, DynamoDB, and Amazon SQS (with a Dead-Letter Queue), defined in TypeScript via AWS CDK.

## Alternatives Considered

- **Long-running container service (ECS/EKS):** Higher idle baseline cost and operational overhead for bursty webhook workloads.
- **GitHub Actions-only workflow:** Requires per-repository workflow configuration, complicates multi-repository App distribution, and lacks centralized rate-limit/cost controls.

## Consequences

- Webhook ingestion stays sub-second and decoupled from AI/static analysis latency.
- Burst capacity is buffered in SQS with bounded Lambda worker concurrency.
- Requires disciplined cold-start management, explicit SQS visibility/Lambda timeout ratios (at least 6x), and strict idempotency.

## Security Considerations

- Separate least-privilege IAM roles for webhook ingress, outbox dispatcher, and review worker.
- No persistent compute servers to patch.

## Reconsideration Triggers

- Sustained high-volume concurrency where always-on containers become significantly cheaper than Lambda, or static-analysis runtime/size limits require isolated ephemeral container tasks.
