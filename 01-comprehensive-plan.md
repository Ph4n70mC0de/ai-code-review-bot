# AI Code Review Bot — Comprehensive Development Plan

## 1. Project Overview

Build a production-grade AI Code Review Bot as a serverless GitHub App that watches pull requests, retrieves the relevant repository context, analyzes code and configuration changes, identifies likely defects and security risks, and publishes focused review findings back to GitHub. The service should combine deterministic analysis with an AI reasoning layer instead of asking a language model to judge the entire diff on its own. Each finding should point to a concrete line or file, explain why it matters, suggest a safer or simpler alternative, and attach a small amount of relevant documentation or learning material when that material is genuinely useful.

The initial operating target is 500+ pull requests per week across open-source repositories. The system should be designed so that higher volume can be handled by increasing asynchronous worker concurrency rather than redesigning the application. The core architecture should remain stateless at the request layer, keep durable state in managed storage, and isolate code-review jobs from the public webhook endpoint.

## 2. Product Goals

### Primary goals

- Automatically review pull requests after relevant GitHub events.
- Produce useful, contextual findings instead of noisy line-by-line commentary.
- Detect correctness, maintainability, reliability, performance, and security issues.
- Run deterministic security and quality checks before invoking an LLM.
- Explain findings with repository-aware context.
- Provide concise learning resources tied to the actual issue.
- Avoid duplicate comments when a pull request is updated repeatedly.
- Surface review status through GitHub Checks and pull-request review comments.
- Keep repository access narrow and auditable.
- Operate economically at the 500+ PR/week target.

### Non-goals for the first release

- Fully autonomous code merging.
- Blindly modifying repository files.
- Replacing a repository's existing CI pipeline.
- Training a custom foundation model.
- Reviewing every unchanged file in the repository.
- Treating an LLM response as proof of a vulnerability.

## 3. Recommended Technology Direction

### GitHub integration

- GitHub App for installation and repository access.
- GitHub webhooks for pull-request lifecycle events.
- GitHub REST API for pull-request metadata, diffs, comments, reviews, and installation tokens.
- GitHub Checks API for a structured review result and line annotations where appropriate.
- Installation access tokens for app-owned automation.

GitHub Apps do not receive permissions by default, so the app should request only the repository and webhook permissions it actually needs. GitHub also recommends using installation access tokens for automation performed independently by the app and avoiding personal access tokens. citeturn693066search0turn693066search7

### Serverless platform

A practical reference architecture is:

- API Gateway or equivalent managed HTTP endpoint for the webhook receiver.
- Serverless function for webhook verification and event normalization.
- Managed queue such as SQS for review jobs.
- Serverless workers for repository retrieval, static analysis, AI analysis, and publishing results.
- Managed key/value store such as DynamoDB for installations, jobs, review state, deduplication keys, and configuration.
- Secrets Manager or equivalent for the GitHub App private key, webhook secret, and model-provider credentials.
- Object storage for short-lived review artifacts when needed.
- Cloud-native logs, metrics, tracing, and alarms.

The important architectural boundary is the queue. GitHub should receive a fast webhook acknowledgement while the heavy review runs asynchronously. GitHub's webhook model supports this pattern, and GitHub's documentation also shows GitHub Apps responding to pull-request events and publishing results back to the pull request. citeturn693066search2

### Application language

Use TypeScript with Node.js for the initial implementation unless there is a strong team reason to prefer Python. TypeScript is a good fit for GitHub App integrations, serverless handlers, schema validation, and API-heavy orchestration. Keep the review engine behind interfaces so the implementation can later move individual analyzers to Python or containerized workers without changing the application contract.

### AI layer

Use a provider abstraction rather than hard-coding the application to one model vendor. The review pipeline should support:

1. Fast classification and triage.
2. Deep reasoning for suspicious or high-value findings.
3. Embedding or retrieval capabilities for documentation and repository conventions when justified.
4. Strict structured output validated against a JSON schema.

### Deterministic analysis

The AI layer should sit on top of conventional tooling, not replace it. Start with repository-native tools where available and add a curated set of scanners such as:

- Semgrep for code patterns.
- Gitleaks or equivalent for secret exposure.
- Dependency and package vulnerability tooling.
- Language-specific linters and type checkers.
- Optional CodeQL integration for repositories that already use it.

The bot should normalize these outputs into a common finding model before passing high-value evidence to the model.

## 4. High-Level Architecture

```text
GitHub Pull Request
        |
        | pull_request webhook
        v
+---------------------------+
| Webhook Receiver          |
| - verify signature        |
| - validate event          |
| - deduplicate             |
| - enqueue job             |
+------------+--------------+
             |
             v
+---------------------------+
| Managed Queue             |
| - retry                   |
| - backoff                 |
| - dead-letter queue       |
+------------+--------------+
             |
             v
+---------------------------+
| Review Orchestrator       |
| - load installation       |
| - fetch PR + diff         |
| - build review context    |
+------+----------+---------+
       |          |
       |          +----------------------+
       |                                 |
       v                                 v
+--------------+                +------------------+
| Static /     |                | Repository       |
| Security     |                | Context Loader  |
| Analyzers    |                | files + config  |
+------+-------+                +--------+---------+
       |                                 |
       +---------------+-----------------+
                       v
             +----------------------+
             | Review Evidence      |
             | normalized findings  |
             +----------+-----------+
                        |
                        v
             +----------------------+
             | AI Review Engine     |
             | - triage              |
             | - reasoning           |
             | - remediation         |
             | - resource selection  |
             +----------+-----------+
                        |
                        v
             +----------------------+
             | Result Validator     |
             | schema + policy      |
             | confidence threshold |
             +----------+-----------+
                        |
              +---------+----------+
              |                    |
              v                    v
      GitHub Checks        PR Comments / Review
              |
              v
       Metrics + Storage
```

## 5. GitHub App Design

### Event model

The first version should subscribe only to the events required for review behavior. At minimum, support pull-request activity that can change reviewable code, such as opened, reopened, synchronize, and ready-for-review. Add comment-driven commands later rather than building command parsing into the first release.

### Permissions

Use least privilege. A typical starting point will require read access to repository contents and metadata, plus pull-request read/write access for publishing findings. Checks write access may be added if the bot publishes a dedicated Check Run. The exact permission set should be finalized from the endpoints the implementation actually uses and verified during app registration. GitHub explicitly recommends selecting the minimum permissions required. citeturn693066search0turn693066search6

### Authentication

- Generate the GitHub App JWT from the app private key.
- Exchange it for an installation access token.
- Cache tokens only for their valid lifetime.
- Never store installation tokens permanently.
- Never use a personal access token as the bot's production credential.
- Rotate the app private key and webhook secret as part of the operational runbook.

GitHub documents installation access tokens as short-lived and reports a one-hour expiration for them. The webhook payload can include the installation ID needed for token generation. citeturn693066search10

### Webhook security

- Verify the GitHub webhook signature before parsing the event as trusted input.
- Reject requests with an invalid or missing signature.
- Record delivery IDs for idempotency.
- Apply strict request-size limits.
- Avoid logging raw repository contents or secrets.
- Return a fast acknowledgement after durable enqueueing or a controlled acceptance path.

GitHub recommends configuring a webhook secret and verifying the incoming signature. citeturn693066search7

## 6. Review Lifecycle

### Step 1 — Receive event

The webhook endpoint receives the GitHub event and checks:

- Signature validity.
- Event type.
- Action type.
- Repository and installation identity.
- Delivery ID.
- Whether the app is enabled for the repository.

### Step 2 — Create review job

Create an idempotency key such as:

```text
installation_id:repository_id:pull_request_number:head_sha
```

Store the job state and send the work to the queue. Duplicate webhook deliveries should converge on one job.

### Step 3 — Resolve repository context

Fetch only the information needed to understand the change:

- PR title and description.
- Base and head SHA.
- Changed-file list.
- Unified diff or file patches.
- Relevant surrounding source code.
- Repository language and build metadata.
- Existing contributor or repository review rules.
- Relevant configuration files.

Avoid sending the entire repository to the model by default.

### Step 4 — Run deterministic analysis

Run the cheapest and most reliable checks first. Examples:

- Secret scanning.
- Dependency vulnerability checks.
- Static analysis.
- Lint and type errors where execution is safe.
- Dangerous API patterns.
- Obvious authorization and input-validation issues.

Normalize results into a common schema:

```json
{
  "ruleId": "SEC-INPUT-001",
  "severity": "high",
  "confidence": 0.94,
  "file": "src/auth/session.ts",
  "startLine": 81,
  "endLine": 88,
  "evidence": "User-controlled value reaches SQL query construction.",
  "source": "static-analyzer"
}
```

### Step 5 — Prepare AI review context

Construct a compact context package:

- Changed code.
- Relevant neighboring code.
- Existing analyzer findings.
- Relevant repository conventions.
- Test changes.
- Dependency changes.
- Security-sensitive files.
- Review policy.

A context builder should rank files and symbols by relevance instead of concatenating large amounts of source text.

### Step 6 — AI analysis

Ask the model to review the change against explicit criteria:

- Correctness.
- Security.
- Reliability.
- Performance.
- Maintainability.
- API compatibility.
- Error handling.
- Test adequacy.

Require structured JSON output. Every finding should contain:

- category
- severity
- confidence
- file
- line range
- concise title
- explanation
- evidence
- recommended fix
- optional learning resource

### Step 7 — Validate and filter

Before publishing anything:

- Validate the JSON schema.
- Reject malformed findings.
- Check that line references exist in the patch.
- Suppress duplicates.
- Suppress low-confidence findings below the configured threshold.
- Enforce policy rules such as never posting secrets in comments.
- Cap the number of comments per PR.
- Merge overlapping findings.

### Step 8 — Publish results

Use the GitHub Checks API for the overall review status and line-level annotations where practical. Publish PR comments only for findings that need developer attention. GitHub supports check runs with annotations that can be shown against changed files, making the Checks surface useful for structured results. citeturn693066search6

### Step 9 — Persist outcome

Store:

- Review job status.
- Head SHA.
- Review duration.
- Analyzer counts.
- AI findings.
- Published comment IDs.
- Final action taken.
- Model and policy versions.

Do not store source code longer than necessary. Where review artifacts must be persisted, define retention limits and encryption requirements first.

## 7. Review Quality Strategy

The project should explicitly optimize for signal, not the number of findings.

### Severity model

- **Critical** — active or highly likely security compromise, data loss, or severe correctness problem.
- **High** — meaningful security, reliability, or functional risk that should block approval in many repositories.
- **Medium** — likely bug, maintainability problem, or measurable performance concern.
- **Low** — useful improvement that is unlikely to break production behavior.
- **Info** — educational observation with no action required.

### Confidence model

Confidence should be independent of severity. A high-severity finding with low confidence should normally be withheld from a public PR comment until stronger evidence is available.

### Noise controls

- Comment only on changed code by default.
- Require evidence for security findings.
- Prefer one strong comment over several overlapping comments.
- Avoid subjective style criticism unless the repository has a documented rule.
- Learn repository conventions from existing configuration and nearby code.
- Re-review only the delta when a PR is updated where possible.

## 8. Security Architecture

Treat repository content as untrusted input. A pull request can contain prompt-injection text, malicious source code, poisoned documentation, binary payloads, or fake instructions aimed at the reviewer.

### Required controls

- Isolate webhook handling from analysis workers.
- Validate all external inputs.
- Use least-privilege GitHub permissions.
- Store credentials in a managed secret store.
- Never execute arbitrary pull-request code inside a privileged production worker.
- Run untrusted analysis in an isolated environment if code execution is required.
- Add outbound network restrictions to analysis sandboxes.
- Prevent prompt injection from overriding system policies.
- Strip or quarantine suspicious instructions embedded in repository files.
- Redact secrets before logging or sending data to third-party services.
- Maintain explicit data-retention rules.

### Supply-chain controls

Pin dependency versions where practical, enable automated dependency updates, scan the bot's own container/build artifacts, and monitor GitHub App credential rotation.

GitHub recommends regular vulnerability scanning for apps themselves and maintaining a security response plan for compromised private keys or secrets. citeturn693066search7

## 9. Data Model

### Installation

```text
installation_id
account_id
account_login
status
allowed_repositories
created_at
updated_at
```

### Repository configuration

```text
repository_id
installation_id
enabled
review_level
severity_threshold
max_comments
ignored_paths
custom_rules
resource_policy
updated_at
```

### Review job

```text
job_id
installation_id
repository_id
pull_request_number
head_sha
status
attempt_count
created_at
started_at
completed_at
error_code
```

### Finding

```text
finding_id
job_id
fingerprint
category
severity
confidence
file_path
start_line
end_line
title
explanation
evidence
recommendation
resource_url
status
```

## 10. Repository Configuration

Support an optional configuration file such as:

```yaml
review:
  enabled: true
  severity_threshold: medium
  max_comments: 12
  run_on_draft: false

paths:
  ignore:
    - "docs/**"
    - "generated/**"

checks:
  security: true
  correctness: true
  performance: true
  maintainability: true
  tests: true

resources:
  enabled: true
  max_per_review: 3
```

The parser should reject unknown high-risk settings rather than silently accepting them.

## 11. Learning Resource Engine

Learning resources should be selected after the finding is established, not used as evidence for a finding.

### Resource selection rules

1. Prefer official documentation.
2. Prefer resources for the exact language, framework, API, or vulnerability class.
3. Keep the list short.
4. Explain why the resource is relevant.
5. Avoid promotional or unrelated links.
6. Cache stable resource metadata where possible.

Example:

```text
Finding: Missing CSRF protection
Learning resources:
- Framework security guide — request forgery protections.
- OWASP reference — CSRF prevention concepts.
```

## 12. API and Internal Interfaces

Keep the internal interfaces explicit so components can be tested independently.

```text
WebhookHandler
  -> EventNormalizer
  -> ReviewJobQueue

ReviewWorker
  -> GitHubClient
  -> DiffLoader
  -> ContextBuilder
  -> StaticAnalyzerRunner
  -> AIReviewer
  -> FindingValidator
  -> ResultPublisher
  -> ReviewRepository
```

The GitHub client should be the only layer that knows GitHub-specific request details. The review domain should operate on repository-neutral models.

## 13. Suggested Project Structure

```text
ai-code-review-bot/
├── apps/
│   ├── webhook/
│   ├── worker/
│   └── admin/
├── packages/
│   ├── github-client/
│   ├── review-domain/
│   ├── analyzers/
│   ├── ai-engine/
│   ├── resource-engine/
│   ├── policy/
│   ├── schemas/
│   └── observability/
├── infrastructure/
│   ├── terraform/
│   └── environments/
├── tests/
│   ├── unit/
│   ├── integration/
│   ├── fixtures/
│   └── evaluation/
├── docs/
│   ├── architecture.md
│   ├── security.md
│   ├── operations.md
│   └── evaluation.md
├── .github/
│   └── workflows/
├── package.json
└── README.md
```

## 14. Testing Strategy

### Unit tests

Test:

- Webhook signature verification.
- Event parsing.
- Idempotency keys.
- Diff parsing.
- Context ranking.
- Finding validation.
- Deduplication.
- Comment formatting.
- Repository configuration.

### Integration tests

Test against a GitHub test repository:

- Installation flow.
- Pull request webhook delivery.
- Token generation.
- Diff retrieval.
- Check creation.
- Comment publication.
- PR synchronization and re-review.

### Security tests

Include:

- Invalid signature requests.
- Replay attempts.
- Prompt injection in source comments.
- Malicious file names.
- Huge diffs.
- Binary files.
- Deliberately vulnerable code.
- Secret-like strings.
- Dependency confusion scenarios.
- Untrusted build scripts.

### AI evaluation set

Create a benchmark repository containing labeled pull requests:

- True-positive bugs.
- False-positive traps.
- Security vulnerabilities.
- Safe refactors that should produce no comment.
- Deliberate prompt injections.
- Ambiguous changes where the correct action is to stay silent.

Track precision, recall, false-positive rate, severity calibration, duplicate rate, and reviewer acceptance rate.

## 15. Observability

Track at least:

- webhook acceptance rate
- queue depth
- review success rate
- retry rate
- dead-letter count
- median and p95 review latency
- GitHub API latency/errors
- analyzer duration
- model latency
- model failure rate
- token usage/cost
- findings per PR
- findings accepted by maintainers
- comments retracted or marked unhelpful

Create alerts for repeated webhook failures, queue backlog, elevated model failures, GitHub API failures, and unusual review-volume spikes.

## 16. Performance and Cost Strategy

500 PRs/week averages roughly 71 PRs/day, but the system should be sized for bursts rather than the average. A good initial target is to comfortably absorb a burst of 20–50 review jobs without dropping events, while allowing the queue to smooth demand.

Cost controls:

- Perform deterministic filtering before model inference.
- Send only changed files plus relevant context.
- Use a smaller model for triage.
- Escalate only difficult findings to a larger model.
- Cache repository metadata.
- Avoid re-reviewing unchanged files.
- Limit resource retrieval.
- Enforce maximum context size per job.
- Track token consumption per repository and per review.

## 17. Failure Handling

The system should assume partial failure is normal.

Examples:

- GitHub API returns rate limit errors -> retry with backoff.
- Model provider times out -> retry once or switch to a fallback provider/model.
- Static scanner crashes -> publish a degraded review status rather than pretending the full review ran.
- Duplicate webhook -> return existing job state.
- Malformed model output -> reject and retry with a constrained repair step.
- Queue poison message -> move to dead-letter storage after the retry budget is exhausted.

Never publish a confident-looking review when required evidence was unavailable.

## 18. Delivery Phases

### Phase 1 — Foundation

Create the repository, TypeScript application, infrastructure skeleton, CI pipeline, linting, testing, structured logging, configuration management, and local development workflow.

### Phase 2 — GitHub App

Register the app, configure minimum permissions, implement webhook signature verification, generate installation tokens, and build the GitHub API client.

### Phase 3 — Async pipeline

Add queueing, idempotency, job persistence, retry behavior, and dead-letter handling.

### Phase 4 — Review engine

Implement diff retrieval, context selection, deterministic analyzers, common finding schema, and AI review orchestration.

### Phase 5 — GitHub publishing

Create Checks, annotations, comments, finding fingerprints, and update-aware re-review behavior.

### Phase 6 — Security hardening

Add sandboxing rules, prompt-injection defenses, secret redaction, abuse limits, strict IAM, data retention, and key-rotation procedures.

### Phase 7 — Evaluation

Build the benchmark suite, measure precision and false-positive rate, inspect reviewer feedback, and tune thresholds.

### Phase 8 — Production rollout

Deploy to a controlled group of open-source repositories, monitor failure modes, publish documentation, and expand gradually toward the 500+ PR/week target.

## 19. Definition of Done

The first production release is complete when:

- A repository can install the GitHub App with documented permissions.
- A pull request reliably triggers one review job.
- Duplicate deliveries do not create duplicate reviews.
- The service can review a representative set of languages used by the target repositories.
- Security findings contain evidence and actionable remediation.
- Low-confidence findings are filtered.
- Results are published through GitHub Checks and/or comments.
- Review updates are tied to the correct commit SHA.
- Webhook requests are authenticated.
- Secrets are never written to application logs.
- The system survives transient GitHub and model-provider failures.
- Metrics and alerts are available.
- A labeled evaluation set shows acceptable precision before broad deployment.
- Documentation covers installation, configuration, security, operations, and troubleshooting.

## 20. Engineering Principles

The project should follow a few rules throughout development:

- Prefer evidence over eloquence.
- Prefer fewer useful comments over many plausible comments.
- Make every automated action traceable to a pull-request SHA.
- Keep GitHub integration isolated from review-domain logic.
- Treat repository content as hostile input.
- Make expensive work asynchronous.
- Make policy explicit and configurable.
- Keep the model replaceable.
- Measure reviewer trust, not just model output volume.

## 21. Reference Documentation

- GitHub Apps overview: https://docs.github.com/en/apps/creating-github-apps/about-creating-github-apps
- GitHub App permissions: https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app
- GitHub App authentication: https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/about-authentication-with-a-github-app
- GitHub App best practices: https://docs.github.com/en/apps/creating-github-apps/about-creating-github-apps/best-practices-for-creating-a-github-app
- GitHub webhooks: https://docs.github.com/en/webhooks
- GitHub Checks API: https://docs.github.com/en/rest/checks/runs

---

**Editorial review note:** This plan deliberately avoids inflated claims such as “perfect AI reviews,” “zero false positives,” or “fully autonomous security auditing.” The design treats AI as one component in a larger review pipeline and makes evaluation and human trust first-class engineering concerns.
