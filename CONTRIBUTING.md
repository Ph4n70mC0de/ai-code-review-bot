# Contributing to AI Code Review Bot

Thank you for contributing. Before making changes, review [docs/IMPLEMENTATION_PLAN.md](docs/IMPLEMENTATION_PLAN.md), [SECURITY.md](SECURITY.md), and the Architecture Decision Records in [docs/adr/](docs/adr/).

## Engineering Workflow (TDD)

We follow test-driven development for new behavior and bug fixes:

1. **Red:** Write a failing test that asserts the expected observable behavior.
2. **Green:** Implement the smallest clean change needed to make the test pass.
3. **Refactor:** Clean up duplication and naming while keeping all checks green.

## Local Verification

Run the full verification suite before opening or updating a pull request:

```bash
npm ci
npm run check
```

Individual checks:

- `npm run format:check` — Verify Prettier formatting.
- `npm run lint` — Run ESLint with strict TypeScript rules.
- `npm run typecheck` — Verify strict TypeScript compilation.
- `npm run test:coverage` — Execute Vitest tests and collect coverage.
- `npm run build` — Build distributable output under `dist/`.

## Code and Security Standards

- **Strict boundaries:** Keep domain logic independent of AWS SDK and Octokit adapter details.
- **Runtime validation:** Validate all external inputs (webhooks, API responses, environment configuration) and all LLM outputs with Zod schemas.
- **No untrusted code execution:** Never execute contributor-controlled PR code, build scripts, or package installs in the review pipeline.
- **Secret hygiene:** Never commit `.env` files, API keys, private keys, or webhook secrets. Never log tokens, authorization headers, or raw source payloads.
- **Documentation integrity:** Update ADRs, runbooks, or specs when changing architecture, permissions, or operational behavior.

## Release & Issue Conventions

- **Commit messages:** Follow Conventional Commits (`feat:`, `fix:`, `docs:`, `refactor:`, `test:`, `build:`, `ci:`).
- **Versioning:** Follow Semantic Versioning (`MAJOR.MINOR.PATCH`) and record notable user-facing and operational changes in [CHANGELOG.md](CHANGELOG.md).
- **Standard issue labels:** `bug`, `enhancement`, `security`, `false-positive`, `documentation`, `dependencies`.
- **Templates:** Use the issue forms under `.github/ISSUE_TEMPLATE/` and the checklist in `.github/PULL_REQUEST_TEMPLATE.md`.
