# ADR-0004: Provider-Neutral AI Abstraction with OpenAI Initial Adapter

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

The AI review engine requires reliable JSON schema adherence for structured findings, strict separation between system instructions and untrusted PR content, and the ability to swap or add LLM providers without rewriting domain orchestration.

## Decision

Define a provider-neutral `ReviewProvider` interface in the application/domain boundary and implement **OpenAI (`OpenAIReviewProvider`)** via the Responses API with Structured Outputs as the initial provider, configured through `OPENAI_API_KEY` (Secrets Manager in AWS) and `OPENAI_MODEL`.

## Alternatives Considered

- **Anthropic, Google Gemini, or AWS Bedrock as initial provider:** Strong future candidates, deferred behind `ReviewProvider` so OpenAI's strict JSON Schema Structured Outputs can establish our baseline evaluation metrics first.
- **Direct SDK calls inside review orchestration:** Couples domain logic to one vendor's request/response format and error codes.

## Consequences

- Candidate findings are constrained by a versioned JSON Schema and re-validated at runtime with Zod before publication.
- Refusals, incomplete responses, rate limits (`429`), and server errors (`5xx`) map to stable internal error codes (`AI_PROVIDER_RATE_LIMITED`, `AI_PROVIDER_UNAVAILABLE`, `AI_OUTPUT_INVALID`).

## Security Considerations

- Untrusted repository content is strictly delimited; the model is given zero external tools, shell access, or URL-fetching capabilities.
- Prompts never include GitHub tokens or AWS secrets; logs never record raw model payloads containing private source code.

## Reconsideration Triggers

- Evaluation metrics show unacceptable cost/latency/precision, or enterprise/compliance requirements prioritize AWS Bedrock or another provider.
