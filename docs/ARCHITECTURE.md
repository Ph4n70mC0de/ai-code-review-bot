# System Architecture Overview

This document summarizes the agreed architecture for the AI Code Review Bot. For full requirements, data schemas, and phase gates, see [docs/IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md).

## Architectural Flow

```mermaid
flowchart TD
    A[GitHub Webhook Event] --> B[API Gateway HTTP API + Webhook Lambda]
    B --> C[HMAC-SHA256 Raw Body Verification + Event Validation]
    C --> D[DynamoDB Transaction: Delivery + ReviewJob + Outbox]
    D --> E[DynamoDB Stream + Outbox Dispatcher Lambda]
    D --> F[Scheduled Outbox Reconciler]
    E --> G[SQS Review Queue + DLQ]
    F --> G
    G --> H[Review Worker Lambda]
    H --> I[GitHub PR Context & Diff Adapter]
    I --> J[Hybrid StaticAnalyzer: BuiltInAnalyzer + Optional SemgrepAdapter]
    I --> K[OpenAI ReviewProvider: Responses API + Structured Outputs]
    J --> L[Finding Normalizer, Validator & Learning Resource Matcher]
    K --> L
    L --> M[Fresh Head SHA Check]
    M --> N[GitHub Check Run + Consolidated PR Review]
```

## Core Components

1. **Webhook Ingress (`POST /webhooks/github`):** Verifies `X-Hub-Signature-256` over raw bytes using timing-safe comparison, validates event/action metadata, and atomically writes delivery idempotency, job state, and outbox records in DynamoDB before returning `202 Accepted`.
2. **Transactional Outbox & SQS Buffering:** A DynamoDB Stream dispatcher and scheduled reconciler deliver outbox records to an SQS Standard Queue backed by a Dead-Letter Queue (DLQ), decoupling webhook latency from analysis work.
3. **Review Worker:** Fetches installation-scoped PR metadata, changed files, and patches without executing contributor code; enforces file filters and token budgets.
4. **Isolated Hybrid Deterministic + AI Analysis:** `ReviewWorkerFunction` invokes the zero-credential `StaticScannerFunction` Lambda (CloudWatch Logs IAM only — zero secrets, DynamoDB, SQS, S3, or KMS access) to run always-available native deterministic rules (`BuiltInAnalyzer`) alongside an optional `SemgrepAdapter` for TypeScript/JavaScript and Python, then invokes `OpenAIReviewProvider` (Responses API with Zod-validated Structured Outputs) behind a provider-neutral `ReviewProvider` interface.
5. **Validation & Publication:** Validates schemas, changed-line mappings, and confidence thresholds; attaches curated learning resources; re-checks the PR head SHA to avoid stale publications; and posts a Check Run summary plus consolidated advisory inline comments.
