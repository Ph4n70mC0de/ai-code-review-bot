# 0002 — npm workspaces with TypeScript ESM

Date: 2026-09-05 · Status: Accepted

## Context

The plan calls for an `apps/` + `packages/` layout with a replaceable review
engine behind explicit interfaces. We needed a monorepo mechanism that adds
minimal tooling, works on Windows and Linux, and suits Lambda deployment.

## Decision

npm workspaces with TypeScript 5 compiled to ES modules (`module:
NodeNext`). Strict mode plus `noUncheckedIndexedAccess`. Relative imports use
`.js` extensions so source matches emitted output. Workspace packages are
scoped `@acrb/` and imported by root name only; Vitest aliases package names
to sources for tests.

## Consequences

- No additional build orchestration (no Nx/Turbo) at this size; revisit if
  build times become a real problem, not before.
- `.js`-extension imports feel unusual but keep `tsc`, `tsx`, and Node in
  exact agreement about module resolution.
- Package `exports` point at `dist/`, so running an app locally builds
  workspace packages first (`npm run dev:webhook` does this automatically).
- Lambda deployables are plain `dist/` directories; no bundler is required
  until package size forces one.
