# 0005 — Vitest, ESLint flat config, Prettier

Date: 2026-09-05 · Status: Accepted

## Context

Phase 1 requires linting, formatting, type checking, and a test framework
that works with TypeScript ESM out of the box, on Windows and Linux, with
minimal configuration.

## Decision

- **Vitest** for tests, co-located as `*.test.ts`, running against sources
  (workspace package names are aliased to `src/`), so tests never wait on a
  build.
- **ESLint 9 flat config** with typescript-eslint's recommended rules
  (non-type-checked for now) and `consistent-type-imports` enforced.
- **Prettier** for formatting, kept out of ESLint (`eslint-config-prettier`);
  markdown is excluded so author-owned documents are not reformatted.
- CI runs lint → format check → typecheck → build → tests on Node 22 and 24,
  plus `npm audit --omit=dev --audit-level=high`.

## Consequences

- Type-aware linting (recommendedTypeChecked) is deliberately deferred; it
  needs project-path plumbing and is worth enabling when the codebase is
  larger than its current size.
- The audit gate intentionally fails only on high/critical advisories; this
  will be revisited as the dependency tree grows.
