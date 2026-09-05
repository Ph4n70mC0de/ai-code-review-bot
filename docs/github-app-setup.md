# GitHub App Setup (Phase 2)

This document covers registering and configuring the GitHub App that the bot
authenticates as. Registration is a GitHub-side, largely manual step; the code
side (JWT signing, token exchange, signature verification) lives in
`packages/github-client`.

## Register the app

1. GitHub → Settings → Developer settings → GitHub Apps → **New GitHub App**.
2. Suggested values:
   - **GitHub App name**: `ai-code-review-bot` (or your org prefix).
   - **Homepage URL**: this repository.
   - **Webhook**: active; point at the deployed webhook endpoint (Phase 3) or
     a local tunnel for development (`npm run dev:webhook`, port 8080).
   - **Webhook secret**: generate a random value of at least 32 characters
     (e.g. `openssl rand -hex 32`). Store it as `GITHUB_WEBHOOK_SECRET`.
3. Download the private key from the app settings page. It is a PKCS#8 PEM.
   Store it in the secrets manager before Phase 3 deployment — never commit
   it, and never serve it through the webhook endpoint. Locally, set it as
   `GITHUB_PRIVATE_KEY` (the PEM content, with `\n` escapes).
4. Note the **App ID** (`GITHUB_APP_ID`) and, per installation, the
   **Installation ID** used by `GitHubClient`.

## Permissions (least privilege)

| Permission | Access | Why |
|---|---|---|
| Repository → Metadata | Read-only | Mandatory for all GitHub Apps; PR metadata and rate-limit accounting. |
| Repository → Contents | Read-only | Read surrounding source context for the review (Phase 4). |
| Repository → Pull requests | Read & write | Read PR metadata/diffs; publish review comments (Phase 8). |
| Repository → Checks | Read & write | Publish Check Runs and annotations (Phase 8). |

Nothing else. In particular: no Administration, no Workflows (workflow file
changes are a common privilege-escalation route), no Members/Organization
permissions for the initial rollout. Revisit only when a feature demonstrably
needs more, and record it in an ADR.

## Subscribed events

- **Pull request** only, for now. Actions the pipeline reacts to (opened,
  reopened, synchronize, ready_for_review) are filtered in Phase 3.

## How authentication works in the code

- `createAppJwt` signs an RS256 JWT (9-minute TTL, 60-second iat backdate for
  clock skew) with the app private key. The JWT is used exactly once per
  token mint — to call `POST /app/installations/{id}/access_tokens`.
- `GitHubClient` exchanges that JWT for a short-lived installation access
  token, caches it in memory only, and refreshes it 5 minutes before expiry.
  A 401 mid-request triggers exactly one retry with a fresh token.
- `verifyWebhookSignature` checks `x-hub-signature-256` (HMAC-SHA256,
  constant-time compare) against the raw request bytes before the payload is
  parsed as trusted input.

Tokens and the private key are never logged (see the redaction denylist in
`packages/observability`) and never persisted.

## Credential rotation

Runbooks for rotating the private key and webhook secret land with Phase 6;
short version until then: generate a second key on the app settings page
(GitHub keeps both active during overlap), update the secret store, remove the
old key. Rotating the webhook secret requires updating the endpoint and the
app settings in quick succession — expect a brief window of rejected
deliveries; GitHub retries failed deliveries.
