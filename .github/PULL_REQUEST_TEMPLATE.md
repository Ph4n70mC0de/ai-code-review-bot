## Summary

Describe the change and link the relevant issue, ADR, or implementation plan section.

## Definition of Done Checklist

- [ ] A failing test was written first for new behavior or bug fixes where applicable (TDD).
- [ ] Unit, integration, contract, or security tests pass locally.
- [ ] External inputs and LLM outputs are validated at runtime with Zod schemas.
- [ ] Error handling and retry classification follow the `AppError` contract.
- [ ] Logs, metrics, and docs do not expose secrets, tokens, or raw source payloads.
- [ ] Contributor-controlled PR code remains unexecuted.
- [ ] Relevant ADRs, runbooks, or documentation have been updated.
- [ ] `npm run check` and `npm run release:check` pass.
