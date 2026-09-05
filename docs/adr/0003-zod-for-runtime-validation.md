# 0003 — zod for runtime validation

Date: 2026-09-05 · Status: Accepted

## Context

Every trust boundary — webhook envelopes, queue messages, AI model output,
repository config files — needs runtime validation with good TypeScript
inference. The plan requires strict rejection of malformed and unknown input,
including unknown high-risk configuration keys.

## Decision

Use zod as the single validation library. Schemas live in `@acrb/schemas`
(domain) and `@acrb/config` (environment). Repository config parsing is
`.strict()` so unknown keys fail. Validation errors are reported in full
(fail fast with all issues, not one per deploy).

## Consequences

- One learning curve and one error format across the whole pipeline.
- Later, the same library validates structured AI model output against the
  finding schema (Phase 6) — a deliberate reuse, not an accident.
- zod's parse cost at hot boundaries is negligible next to network and model
  latency.
