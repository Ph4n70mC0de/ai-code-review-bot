# AI Code Review Bot — Project Roadmap

## Target

Build and operate a serverless GitHub App that reviews pull requests, detects high-value code and security issues, explains the findings, recommends useful learning resources, and publishes results directly in GitHub.

**Initial scale target:** 500+ pull requests/week  
**Primary quality target:** high precision and low reviewer noise  
**Deployment model:** serverless, asynchronous, least privilege

---

## Phase 0 — Product Definition

### Work

- Define target repositories and supported languages.
- Define review categories and severity levels.
- Define what the bot is allowed to comment on.
- Define unacceptable behavior, including unsupported autonomous actions.
- Decide the initial model/provider strategy.
- Establish success metrics.

### Deliverables

- Product requirements document.
- Review policy.
- Severity and confidence rubric.
- Initial evaluation dataset outline.
- Architecture decision record.

### Exit criteria

The team can explain what the bot should flag, what it should ignore, and how a “good” review will be measured.

---

## Phase 1 — Repository and Engineering Foundation

### Work

- Create repository and branch strategy.
- Set up TypeScript/Node.js project.
- Add linting, formatting, type checking, and tests.
- Add CI with dependency and security checks.
- Add structured logging and configuration loading.
- Create development, staging, and production environments.

### Deliverables

```text
apps/
packages/
infrastructure/
tests/
docs/
.github/workflows/
```

### Exit criteria

A clean commit can be built, tested, linted, and deployed to a non-production environment.

---

## Phase 2 — GitHub App Integration

### Work

- Register the GitHub App.
- Configure the minimum repository permissions.
- Configure pull-request webhook events.
- Generate and validate App JWTs.
- Generate installation access tokens.
- Build a typed GitHub API client.
- Verify webhook signatures.
- Record delivery IDs for idempotency.

### Deliverables

- Working GitHub App.
- Webhook receiver.
- Installation authentication module.
- GitHub API client.
- Integration tests.

### Exit criteria

Opening or updating a test pull request results in a verified webhook reaching the service without exposing credentials.

---

## Phase 3 — Serverless Job Pipeline

### Work

- Add managed queue.
- Add review-job persistence.
- Implement idempotency keys.
- Add exponential retry policy.
- Add dead-letter queue.
- Add job status transitions.
- Add worker concurrency controls.

### State model

```text
RECEIVED
  -> QUEUED
  -> RUNNING
  -> PUBLISHING
  -> COMPLETED

Failure path:
  RUNNING -> RETRYING -> DEAD_LETTER
```

### Exit criteria

A burst of webhook events can be accepted without performing heavy analysis inside the public webhook request.

---

## Phase 4 — Pull Request Context Engine

### Work

- Fetch PR metadata.
- Fetch changed files and patches.
- Resolve base/head SHA.
- Load relevant source context.
- Identify language and framework.
- Read project configuration files.
- Rank relevant files and symbols.
- Enforce context-size limits.

### Deliverables

- Diff loader.
- Context builder.
- Repository metadata cache.
- Context ranking tests.

### Exit criteria

The review worker can build a small, reproducible context package for the same pull-request SHA.

---

## Phase 5 — Deterministic Review Layer

### Work

Add conventional analysis before AI reasoning:

- Secret scanning.
- Dependency vulnerability scanning.
- Static analysis.
- Lint/type analysis where available.
- Dangerous API detection.
- Input validation and authorization rules.

Normalize everything into one finding schema.

### Exit criteria

The pipeline can identify deterministic findings independently of the AI model and can pass only relevant evidence to the AI layer.

---

## Phase 6 — AI Review Engine

### Work

- Define review prompt and system policy.
- Add structured JSON output.
- Validate model output against a schema.
- Implement evidence requirements.
- Add confidence scoring.
- Add severity classification.
- Add finding deduplication.
- Add model/provider abstraction.
- Add fallback behavior for provider failure.

### Review categories

```text
Correctness
Security
Reliability
Performance
Maintainability
Testing
API Compatibility
```

### Exit criteria

The AI engine can produce valid, evidence-backed findings and can explicitly choose to produce no finding.

---

## Phase 7 — Result Policy and Noise Control

### Work

- Suppress low-confidence findings.
- Require changed-code references where applicable.
- Merge overlapping findings.
- Cap comments per PR.
- Add finding fingerprints.
- Avoid duplicate comments after new commits.
- Support repository-specific rules.

### Key principle

**Silence is a valid result.** A PR with no actionable issues should not be forced to receive an AI-generated comment.

### Exit criteria

The bot consistently prefers a small number of defensible findings over a large number of speculative ones.

---

## Phase 8 — GitHub Publishing

### Work

- Create/update Check Runs.
- Add line-level annotations where appropriate.
- Publish focused PR comments.
- Link findings to exact review SHAs.
- Track published comment IDs.
- Update stale results when a PR changes.

### Exit criteria

Developers can understand the review without opening an external dashboard.

---

## Phase 9 — Learning Resource Engine

### Work

- Classify the established finding.
- Select a small number of relevant resources.
- Prefer official documentation and trusted security references.
- Explain the relationship between the finding and each resource.
- Cache resource metadata.

### Exit criteria

Learning resources improve developer understanding without increasing review noise or replacing evidence.

---

## Phase 10 — Security Hardening

### Work

- Apply least-privilege IAM.
- Rotate GitHub App credentials.
- Add secure secret storage.
- Redact sensitive data from logs.
- Add prompt-injection defenses.
- Treat repository content as hostile input.
- Isolate untrusted code execution.
- Restrict worker network access.
- Add request-size and rate limits.
- Define data retention and deletion behavior.

### Security tests

- Invalid signatures.
- Replay attempts.
- Prompt injection.
- Malicious repository instructions.
- Secret-like content.
- Oversized diffs.
- Binary files.
- Malicious build/test scripts.
- Dependency attack scenarios.

### Exit criteria

The security model is documented, tested, and reviewed before broad installation.

---

## Phase 11 — Evaluation and Benchmarking

### Build a benchmark repository

Include:

- Realistic correctness bugs.
- Realistic security issues.
- Safe changes that should receive no comment.
- Deliberate false-positive traps.
- Large refactors.
- Dependency updates.
- Test-only changes.
- Prompt-injection attempts.
- Ambiguous cases where the correct response is uncertainty.

### Measure

| Metric | Purpose |
|---|---|
| Precision | Measures how often findings are actually useful/correct |
| Recall | Measures how many known issues are detected |
| False-positive rate | Measures reviewer noise |
| Severity calibration | Checks whether severity matches reality |
| Duplicate rate | Measures repeated or overlapping comments |
| Review latency | Measures developer wait time |
| Cost/review | Measures economic sustainability |
| Maintainer acceptance | Measures real-world usefulness |

### Exit criteria

The evaluation results justify the chosen thresholds and reveal known weaknesses before production expansion.

---

## Phase 12 — Observability and Reliability

### Work

Monitor:

- Webhook success rate.
- Queue depth.
- Review success/failure rate.
- Retry counts.
- Dead-letter messages.
- GitHub API errors.
- Model errors.
- p50/p95 review latency.
- Token usage and cost.
- Findings per PR.
- Maintainer feedback.

### Alerts

Create alerts for:

- Repeated webhook failures.
- Growing queue backlog.
- Sustained provider failures.
- High error rate.
- Unusual PR volume spikes.
- Dead-letter growth.
- Credential or secret incidents.

### Exit criteria

An operator can identify what failed, where it failed, and which pull requests were affected without reading raw production logs manually.

---

## Phase 13 — Controlled Production Rollout

### Rollout sequence

1. Internal test repositories.
2. Small group of trusted open-source repositories.
3. Measure quality and operational stability.
4. Tune thresholds and comment limits.
5. Expand repository count.
6. Validate sustained throughput.
7. Move toward the 500+ PR/week operating target.

### Exit criteria

The service handles normal and burst traffic without losing webhook events and maintains acceptable review quality under real repository diversity.

---

# Milestone Checklist

## M1 — App Skeleton

- [ ] Repository created
- [ ] TypeScript project configured
- [ ] CI enabled
- [ ] Test framework configured
- [ ] Logging configured
- [ ] Environment separation created

## M2 — GitHub Integration

- [ ] GitHub App registered
- [ ] Minimum permissions selected
- [ ] Webhook endpoint live
- [ ] Signature validation complete
- [ ] Installation authentication complete
- [ ] PR events processed

## M3 — Review Pipeline

- [ ] Queue configured
- [ ] Idempotency implemented
- [ ] Diff retrieval implemented
- [ ] Context builder implemented
- [ ] Analyzer framework implemented
- [ ] AI provider abstraction implemented

## M4 — Review Quality

- [ ] Structured finding schema
- [ ] Evidence validation
- [ ] Severity model
- [ ] Confidence threshold
- [ ] Deduplication
- [ ] Comment cap
- [ ] No-finding behavior

## M5 — GitHub UX

- [ ] Check Run published
- [ ] Annotations published
- [ ] PR comments published
- [ ] Stale findings handled
- [ ] Review SHA tracked

## M6 — Security

- [ ] Secret redaction
- [ ] Least-privilege permissions
- [ ] Prompt-injection defenses
- [ ] Isolation for code execution
- [ ] Credential rotation procedure
- [ ] Retention policy
- [ ] Security test suite

## M7 — Production Readiness

- [ ] Evaluation benchmark complete
- [ ] p95 latency measured
- [ ] Cost/review measured
- [ ] Reliability alerts enabled
- [ ] Runbooks written
- [ ] README complete
- [ ] Controlled rollout complete

---

# Suggested Backlog After v1

The first release should stay focused. After the core pipeline is stable, consider:

- `/review` and `/explain` pull-request commands.
- Review policies per repository or organization.
- Custom organization rules.
- Historical repository learning with strict retention limits.
- Suggested patches shown for human approval.
- Review summaries for maintainers.
- Trend dashboards for recurring security and quality issues.
- Support for additional code-hosting platforms through a provider-neutral domain model.
- Human feedback loops for accepted, rejected, or ignored findings.

Avoid auto-merging, automatic code changes, or broad autonomous permissions until the review quality and security model have been validated with real usage.

---

# Editorial Quality Gate

Before merging a feature, review both the implementation and the written output for common AI-generated failure modes:

- Remove vague claims that are not backed by measurements.
- Replace generic statements with concrete engineering decisions.
- Remove repeated summaries that add no new information.
- Avoid excessive headings when a short paragraph is clearer.
- Do not call every feature “robust,” “seamless,” “scalable,” or “production-ready” without evidence.
- Record trade-offs instead of pretending every choice is obviously correct.
- Keep comments written for developers, not for marketing copy.
- Prefer specific limitations over polished-sounding promises.

The final documentation should read like an engineering project that has been designed, tested, and operated—not like a generated feature list.
