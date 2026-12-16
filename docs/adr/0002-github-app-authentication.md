# ADR-0002: GitHub App Authentication and Least-Privilege Permissions

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

The bot needs installation-scoped access to subscribed repositories to read PR diffs/files and publish Check Runs and Pull Request review comments.

## Decision

Integrate as a GitHub App using installation access tokens minted from an App private key stored in AWS Secrets Manager, requesting only:

- Metadata: Read
- Contents: Read
- Pull requests: Read and Write
- Checks: Read and Write

## Alternatives Considered

- **OAuth App / Personal Access Token (PAT):** Broad user-level blast radius, lacks Check Run ownership under a dedicated App identity, and does not scale cleanly across community installations.

## Consequences

- Fine-grained per-installation repository selection and automatic installation lifecycle webhooks (`created`, `deleted`, `suspend`, `unsuspend`).
- Installation tokens expire and must be cached strictly partitioned by `installation_id`.

## Security Considerations

- Private keys and webhook secrets never enter source control, logs, or plaintext Lambda environment variables.
- No auto-approval, `REQUEST_CHANGES`, or branch-write permissions are requested in the MVP.

## Reconsideration Triggers

- Future features requiring new GitHub API capabilities (which require a formal threat-model review before adding permissions).
