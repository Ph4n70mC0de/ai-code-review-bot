# ADR-0010: Operational Kill Switches, Fairness Limiting, and Cost Controls

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

Unbounded LLM analysis under PR storms, prompt-injection incidents, or runaway PR updates can cause disproportionate OpenAI bills, noise, or rate-limit exhaustion across shared installations.

## Decision

Enforce multi-layer operational guardrails in `src/domain/policies/operational-controls.ts`, `AiReviewService`, `GitHubReviewPublisher`, `review-worker.handler.ts`, and CDK worker defaults:

1. **Emergency Kill Switches:** `ENABLE_AI_ANALYSIS` (`false` skips LLM calls and preserves deterministic static-analysis `PARTIAL` Check Runs) and `ENABLE_INLINE_PUBLICATION` (`false` suppresses PR review inline comments while publishing Check Run summaries).
2. **Per-Review & Weekly Cost Controls:** Enforce token/file budgets (`DEFAULT_MAX_INPUT_TOKENS = 24_000`), per-review warning threshold (`MAX_COST_PER_REVIEW_USD`), and rolling 7-day `CostBudgetTracker` ceiling (`MAX_WEEKLY_BUDGET_USD`).
3. **Per-Installation Fairness:** `InstallationFairnessLimiter` (`MAX_REVIEWS_PER_INSTALLATION_PER_HOUR`) prevents a noisy installation from starving other tenants.

## Alternatives Considered

- **Manual CloudFormation redeployment to disable features during incidents:** Too slow compared to toggling Lambda environment feature flags or rolling spend ceilings.
- **Unrestricted global concurrency:** Allows one high-volume repository to exhaust GitHub/OpenAI quotas for all other installations.

## Consequences

- Incident responders can degrade gracefully from full AI+inline review -> deterministic static-only -> summary-only without taking down webhook ingestion.
- Partial reviews explicitly disclose active kill switches in Check Run limitations.

## Security Considerations

- Fail-closed defaults preserve webhook signature validation and deterministic secret/vulnerability checks even when AI calls are disabled.

## Reconsideration Triggers

- Multi-region or multi-account deployments require centralized DynamoDB/AppConfig dynamic feature flags synchronized across all worker instances instead of Lambda environment variables and in-memory trackers.
