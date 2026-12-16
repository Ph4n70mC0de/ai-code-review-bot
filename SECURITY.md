# Security Policy

## Supported Versions

This repository is currently in pre-release MVP development. Security fixes are applied to the `main` branch.

## Reporting a Vulnerability

If you discover a security vulnerability, **do not open a public GitHub issue** with exploit details.

Report vulnerabilities privately to the repository maintainers via GitHub Security Advisories (Private Vulnerability Reporting) on `Ph4n70mC0de/ai-code-review-bot` or directly to the project security contact. Include:

- A description of the issue and affected component(s).
- Steps to reproduce or a minimal proof of concept.
- Potential impact and suggested remediation, if known.

We aim to acknowledge reports promptly and coordinate disclosure once a fix is verified.

## Core Security Invariants

The AI Code Review Bot adheres to the following non-negotiable security controls:

1. **Webhook authenticity:** GitHub webhooks must be verified with HMAC-SHA256 over the raw request body using a timing-safe comparison before parsing or enqueueing.
2. **Untrusted-data boundary:** Pull-request diffs, source files, filenames, commit messages, PR descriptions, and issue text are untrusted data. Prompts strictly separate system instructions from untrusted content, and the LLM has no shell, filesystem, or web-browsing tools.
3. **No contributor code execution:** The MVP never executes PR scripts, tests, builds, or package installations. Static analysis operates purely on fetched text/AST data in credential-restricted contexts.
4. **Least privilege:** GitHub App permissions are limited to Metadata (read), Contents (read), Pull requests (read/write), and Checks (read/write). Each Lambda function uses a dedicated least-privilege IAM role.
5. **Secret and log redaction:** Secrets live in AWS Secrets Manager (never in code or plaintext logs). Structured loggers redact tokens, PEM private keys, signatures, passwords, and API keys.
6. **Tenant isolation and stale-SHA protection:** Records and caches are scoped by installation/repository, and head SHAs are re-verified immediately before publishing reviews.
