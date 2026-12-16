# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Milestone A project foundation and documentation (`README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `LICENSE`, `docs/IMPLEMENTATION_PLAN.md`, `docs/ARCHITECTURE.md`, `docs/DATA_RETENTION.md`, `docs/THREAT_MODEL.md`, `docs/OPERATIONS_RUNBOOK.md`, and ADRs `0001`–`0005`).
- Strict TypeScript, ESLint v9, Prettier, and Vitest configuration targeting Node.js >= 22.
- Shared core primitives in `src/shared/` with TDD unit tests:
  - Stable error taxonomy and external error sanitization (`errors.ts`).
  - Structured JSON logger with correlation ID generation and deep secret redaction (`logger.ts`).
  - Runtime non-secret base configuration loader validated by Zod (`config.ts`).
- GitHub Actions CI workflow (`.github/workflows/ci.yml`) and Dependabot configuration (`.github/dependabot.yml`).
