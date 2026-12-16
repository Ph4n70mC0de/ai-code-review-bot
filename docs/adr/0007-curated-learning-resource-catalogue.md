# ADR-0007: Curated Learning Resource Catalogue and ID-Based Matching

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

To help contributors understand the root cause behind findings without hallucinating broken or malicious links, every attached learning URL must point to vetted, authoritative technical documentation.

## Decision

Maintain a version-controlled curated resource catalogue (`resources/learning-catalogue/catalogue.json` + Lambda-bundled mirror `src/adapters/resources/default-catalogue.ts`) behind `LearningResourceCatalogue`. Models may only return resource IDs, CWE IDs, or categories; `CuratedLearningResourceCatalogue` resolves matches strictly against allowlisted HTTPS hostnames (`cheatsheetseries.owasp.org`, `cwe.mitre.org`, `www.typescriptlang.org`, `nodejs.org`, `docs.python.org`, `developer.mozilla.org`).

## Alternatives Considered

- **Allowing the LLM to emit arbitrary URLs:** Unacceptable phishing/hallucination risk.
- **Runtime web search or RAG vector database in MVP:** Adds latency, operational dependencies, and retrieval prompt-injection surface before baseline catalogue effectiveness is measured.

## Consequences

- Hallucinated `resource_ids` and untrusted external Markdown links are stripped cleanly at validation time.
- Updating links requires updating the version-controlled catalogue and passes automated CI parity checks (`npm run release:check`).

## Security Considerations

- Enforced by `LearningResourceSchema` (HTTPS + hostname allowlist) and `sanitizeMarkdownText` stripping arbitrary `[text](url)` Markdown links from model output.

## Reconsideration Triggers

- Catalogue match coverage is measured as insufficient for newly added languages/frameworks, justifying a formally threat-modelled, tenant-isolated retrieval corpus.
