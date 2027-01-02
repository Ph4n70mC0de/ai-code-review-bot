# Model & AI Provider Migration Policy

This document defines the deprecation, evaluation, security, and rollout process for changing LLM models or providers, matching Phase 11 of [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md).

---

## 1. Architecture Boundary

All LLM interactions sit behind the provider-neutral `ReviewProvider` interface in [`src/application/review-orchestrator/review-provider.port.ts`](../src/application/review-orchestrator/review-provider.port.ts). Changing models or adding a new provider must not require edits to domain logic, validation, deduplication, or GitHub publication services.

To add a new provider:

1. Create an adapter under `src/adapters/ai/<provider>-review.provider.ts` implementing `ReviewProvider`.
2. Enforce strict runtime validation (`AiReviewOutputSchema`), zero external tools (`tools: []`), zero retention where supported (`store: false`), bounded timeouts, and normalized `AppError` codes (`AI_PROVIDER_RATE_LIMITED`, `AI_PROVIDER_UNAVAILABLE`, `AI_OUTPUT_INVALID`).
3. Add a dedicated secret provider (AWS Secrets Manager) with least-privilege IAM restricted to `ReviewWorkerFunction`.
4. Add unit tests covering rate limits, 5xx errors, timeouts, malformed JSON, schema repair, and refusal handling.

---

## 2. Mandatory Threat-Model & Privacy Checkpoint

Per Section 15.4 of [IMPLEMENTATION_PLAN.md](./IMPLEMENTATION_PLAN.md), before sending repository context to a new model or provider:

- Review the provider's **data retention, training opt-out, encryption, and regional processing terms**.
- Confirm the new adapter preserves the `<untrusted_pr_data>` trust boundary and cannot invoke tools, shell commands, or arbitrary URL fetches.
- Update [DATA_RETENTION.md](./DATA_RETENTION.md), [INSTALLATION_GUIDE.md](./INSTALLATION_GUIDE.md), and [THREAT_MODEL.md](./THREAT_MODEL.md).
- Run prompt-injection security tests (`tests/security/prompt-injection.test.ts`).

---

## 3. Evaluation Gates

Run both offline and live evaluation suites before promoting a model or prompt change:

```bash
# 1. Deterministic CI evaluation & prompt/catalogue parity
npm run test:eval
npm run release:check

# 2. Live model evaluation against the versioned fixture suite
EVAL_LIVE=true OPENAI_API_KEY=<KEY> OPENAI_MODEL=<CANDIDATE_MODEL> npm run test:eval
```

Compare candidate metrics against the current production baseline:

- Precision, recall, and false-positive rate
- Changed-line location accuracy
- Severity agreement and actionability
- Duplicate rate
- p50/p95 latency
- Average estimated cost per completed PR

Do **not** promote a model solely because it produces more findings.

---

## 4. Pricing, Budgets & Telemetry

Before enabling a new model:

1. Update pricing rates in `DEFAULT_MODEL_PRICING` (`src/adapters/ai/openai-review.provider.ts`) or the new provider adapter.
2. Re-check `MAX_COST_PER_REVIEW_USD`, `MAX_WEEKLY_BUDGET_USD`, and `MAX_INSTALLATION_WEEKLY_BUDGET_USD` in `infra/stacks/ai-code-review-bot-stack.ts`.
3. Update `openaiModel` (or provider env config) in `infra/config/environment.ts`.

---

## 5. Staged Rollout & Instant Rollback

1. **Development:** Deploy candidate model and run smoke tests + `tests/e2e/` scenarios.
2. **Staging:** Enable candidate model on staging repos, monitor CloudWatch alarms (`AiProviderErrorsAlarm`, `AiProviderRateLimitAlarm`, `PerReviewCostAlarm`, `DailySpendWarningAlarm`) and `npm run ops:weekly-report`.
3. **Production canary:** Roll out to selected internal/beta repos with maintainer feedback tracked via `npm run ops:finding-feedback`.
4. **Rollback:** Revert `OPENAI_MODEL` (or activate `ENABLE_AI_ANALYSIS=false` to fall back immediately to deterministic-only static analysis without code rebuild).

---

## 6. Deprecation Window & Recordkeeping

- Announce model or provider deprecations in [CHANGELOG.md](../CHANGELOG.md) with the planned cutover date.
- Record provider switches as an ADR in `docs/adr/` (superseding or updating [0004-ai-provider-abstraction-openai.md](./adr/0004-ai-provider-abstraction-openai.md)).
- Keep the previous provider adapter/config runnable through at least one release cycle after cutover so rollback remains immediate.
