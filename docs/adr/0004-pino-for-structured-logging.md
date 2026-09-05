# 0004 — pino for structured logging

Date: 2026-09-05 · Status: Accepted

## Context

The plan requires structured logs with source/secret redaction, measurable
latency characteristics, and a path to metrics and tracing (Phase 12) without
replacing the logging layer.

## Decision

Use pino. Deployed environments write JSON to stdout; pretty-printing exists
only for local development (`LOG_PRETTY=true`, pino-pretty transport). A
redaction denylist censors credential-like properties on every line. Call-site
discipline still applies: diffs and source code are never passed to the logger
at all; redaction is the second line of defense, not the first.

## Consequences

- Very low overhead; safe in Lambda hot paths.
- One JSON line per event composes naturally with CloudWatch Logs Insights
  queries and later metric extraction.
- Denylist redaction is not exhaustive by nature; Phase 6 adds explicit
  redaction helpers for findings and evidence before broader rollout.
