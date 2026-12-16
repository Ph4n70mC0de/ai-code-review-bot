# Threat Model Baseline

This document summarizes the MVP threat model and security controls from Section 15 of [docs/IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md).

## Protected Assets

- GitHub App private key, webhook secret, and installation access tokens.
- OpenAI API credentials (`OPENAI_API_KEY`) stored in AWS Secrets Manager.
- Customer/contributor repository source code, diffs, and private PR metadata.
- DynamoDB job state, SQS queues, and optional S3 temporary artifacts.

## Threat Matrix

| Threat                      | Vector                                                        | Control / Mitigation                                                                                                      |
| --------------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Forged webhook              | Unauthenticated `POST /webhooks/github`                       | Verify `X-Hub-Signature-256` HMAC over raw bytes with timing-safe comparison; enforce HTTPS and body limits.              |
| Replay / duplicate delivery | Repeated `X-GitHub-Delivery`                                  | Conditional DynamoDB transaction (`delivery#{id}`) and logical review idempotency.                                        |
| Prompt injection            | Malicious instructions in PR code, diffs, comments, or titles | Strict untrusted-data boundary in system prompt; zero LLM tools/shell/browsing; Zod output schema + diff-line validation. |
| Malicious code execution    | Contributor-controlled build/test scripts                     | No PR code execution in MVP; static analysis runs without GitHub write tokens or arbitrary network access.                |
| Cross-tenant data leak      | Shared cache or unscoped query                                | Partition keys and token caches scoped strictly by `installation_id` and `repository_id`.                                 |
| Secret exposure             | Tokens or keys in logs, prompts, or errors                    | Secrets Manager, `redactSensitiveData` in structured logger, secret-file exclusions, sanitized external error payloads.   |
| Stale or duplicate reviews  | New commit pushed mid-review or SQS retry                     | Re-fetch PR head SHA immediately before publication; conditional state transitions and publication ledger.                |
| Denial of wallet            | Oversized PRs or webhook floods                               | File filters, per-PR token/file/call budgets, SQS buffering, worker concurrency caps, and cost alarms.                    |

## Threat-Model Review Checkpoints

A formal threat-model review is required before:

1. Enabling public GitHub App installations.
2. Requesting additional GitHub App permissions or webhook events.
3. Increasing source retention or adding embeddings/RAG retrieval.
4. Adding any sandboxed code or test execution feature.
5. Adding or changing external LLM providers.
