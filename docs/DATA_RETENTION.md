# Data Retention and Privacy Policy (MVP Baseline)

This document defines the MVP data handling, retention, and deletion rules derived from Section 11.3 of [docs/IMPLEMENTATION_PLAN.md](IMPLEMENTATION_PLAN.md).

## Data Classification & Retention Rules

| Data Category                        | Storage Location                                                                         | Retention                                                                  | Notes                                                                                                                                      |
| ------------------------------------ | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Webhook raw payloads                 | Not persisted by default                                                                 | Ephemeral (in-memory only)                                                 | Retain only delivery ID, event type, status, and diagnostic hashes.                                                                        |
| Source code & PR diffs               | In-memory during worker execution; optional encrypted S3 artifact for oversized payloads | <= 24 hours if S3 is used                                                  | Never logged in application logs; KMS-encrypted with strict worker IAM access.                                                             |
| Delivery idempotency records         | DynamoDB                                                                                 | Short TTL (e.g., 7 days)                                                   | Prevents duplicate webhook processing without unbounded growth.                                                                            |
| Review job metadata, findings, usage | DynamoDB                                                                                 | Operational/audit period (findings & usage: 90d TTL; bounded on uninstall) | Contains no raw source files, code snippets, or credentials; keyed by installation and repository (`REVIEW_FINDING` stores metadata only). |
| Per-installation spend buckets       | DynamoDB (`INSTALLATION_BUDGET_BUCKET`)                                                  | 14-day TTL (bounded on uninstall)                                          | Tracks rolling 7-day USD spend per installation for cost protection without storing code.                                                  |
| Secrets & private keys               | AWS Secrets Manager                                                                      | Rotated on schedule                                                        | Never stored in DynamoDB, S3, environment plaintext, or logs.                                                                              |
| Installation access tokens           | Short-lived worker memory cache                                                          | Until <= expiration                                                        | Isolated by `installation_id`; never persisted or logged.                                                                                  |

## Uninstallation and Deletion Workflow

- Receiving an `installation` (`deleted` / `suspend`) or `installation_repositories` (`removed`) webhook immediately blocks new review jobs for the affected installation or repository.
- In-flight or queued jobs check installation eligibility before fetching context and before publishing results.
- Repository-specific configuration and retained metadata are deleted or expired according to the published deletion policy upon uninstallation.

## External AI Processing Notice

- Scoped, filtered pull-request diffs and minimal supporting context are transmitted over HTTPS to the configured LLM provider (OpenAI Responses API for MVP) solely to generate structured review feedback.
- Secret-bearing files (e.g., `.env`) and binary/vendored artifacts are excluded by policy and never intentionally sent to the LLM provider.
