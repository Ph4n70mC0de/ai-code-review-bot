# 0006 — GitHub App authentication without new auth dependencies

Date: 2026-09-05 · Status: Accepted

## Context

Phase 2 needs App JWT signing (RS256), installation-token exchange, and
webhook signature verification. The obvious shortcut is the `jsonwebtoken`
npm package; GitHub's own App docs link to it.

## Decision

Sign and verify JWTs with `node:crypto` (`createSign`/`createVerify`) inside
`packages/github-client` rather than adding an auth dependency. The surface we
need is small: one header, one payload, one algorithm. Webhook verification
uses `createHmac` + `timingSafeEqual`.

## Consequences

- No transitive dependency exposure for the most security-sensitive code path
  in the service; the ~60 lines of JWT logic are fully reviewed and tested
  (including signature verification against a generated keypair).
- We own the details: 9-minute TTL, 60-second iat backdate for clock skew,
  base64url encoding. These are now explicit and tested rather than implicit
  in a library's defaults.
- If we later need more JOSE features (JWKS, encryption, other algorithms),
  revisit with an ADR rather than growing the hand-rolled code.
