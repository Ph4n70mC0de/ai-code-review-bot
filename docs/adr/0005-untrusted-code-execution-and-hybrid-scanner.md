# ADR-0005: Untrusted Code Execution Policy and Hybrid Static Analyzer

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

Pull-request code, scripts, and package manifests come from untrusted contributors. Running contributor build scripts or tests inside AWS Lambda creates severe remote code execution and credential-exfiltration risks. At the same time, deterministic static analysis is needed to complement LLM reasoning across our initial MVP languages (**TypeScript / JavaScript** and **Python**).

## Decision

1. **Zero execution of contributor code:** The MVP never executes PR code, build commands, tests, or package installs.
2. **Hybrid `StaticAnalyzer`:** Combine:
   - `BuiltInAnalyzer` (always enabled): Native deterministic rules for TypeScript/JavaScript (e.g., `eval`, unsafe `child_process`, command injection, XSS patterns, hardcoded secrets) and Python (e.g., `eval`/`exec`, unsafe `pickle`, SQL injection patterns, unsafe `subprocess`).
   - `SemgrepAdapter` (optional): External CLI integration for broader rule coverage, normalized to the internal finding contract and tested with fixtures so local development and standard CI do not require a Semgrep binary.

## Alternatives Considered

- **Semgrep CLI only:** Fails or degrades to zero deterministic coverage in environments without the Semgrep binary.
- **Built-in rules only:** Limits future expansion to rich community/custom Semgrep rulesets.
- **Sandboxed PR execution in MVP:** Disproportionate security and infrastructure complexity before core review quality is proven.

## Consequences

- Local tests and CI run cleanly with zero external scanner binary dependencies.
- Unavailable external scanner (`SemgrepAdapter`) is reported transparently as a distinct state, never confused with a clean scan of zero findings.

## Security Considerations

- Secret values detected by static rules are redacted before leaving the scanner layer.
- Any future external scanner execution runs with pinned versions, timeouts, safe argument passing (no shell interpolation), restricted network access, and zero GitHub write credentials.

## Reconsideration Triggers

- Demand for dynamic test verification or build-time type resolution requiring a separately threat-modeled, isolated ephemeral sandbox.
