# GitHub App Installation & Privacy Guide

This guide is for open-source maintainers and repository owners installing the **AI Code Review Bot** GitHub App.

---

## 1. Installing the GitHub App

1. Open the GitHub App installation page provided by the platform operator.
2. Select **Only select repositories** and choose the repositories where you want automated advisory reviews.
3. Click **Install**. New eligible pull requests (`opened`, `reopened`, `synchronize`, `ready_for_review`) are reviewed automatically.

### Advisory-Only Guarantee

The bot **never** approves, rejects, merges, pushes commits, modifies branches, or posts `REQUEST_CHANGES` reviews. It publishes:

- One consolidated **`AI Code Review`** Check Run summary per analyzed commit SHA.
- Selected inline review comments (`event: COMMENT`) mapped strictly to changed diff lines.

Human maintainers always retain final decision authority.

---

## 2. Permissions & Webhook Events Explained

The App requests only the minimum permissions required to read pull-request diffs and publish advisory feedback:

| Permission    | Access         | Why It Is Needed                                             |
| ------------- | -------------- | ------------------------------------------------------------ |
| Metadata      | Read-only      | Required repository metadata access                          |
| Contents      | Read-only      | Read changed source context and base-branch config file      |
| Pull requests | Read and Write | Read PR metadata/diffs and post consolidated review comments |
| Checks        | Read and Write | Create, update, and complete `AI Code Review` Check Runs     |

The App does **not** request Administration, Actions, Secrets, Deployments, Commit Statuses, or Issues write permissions.

Subscribed webhook events:

- `pull_request` (`opened`, `reopened`, `synchronize`, `ready_for_review`, `closed`)
- `installation` (`created`, `deleted`, `suspend`, `unsuspend`)
- `installation_repositories` (`added`, `removed`)
- `check_run` (`rerequested`)

---

## 3. Repository Configuration (`.ai-code-review.json`)

To opt out or tailor reviews without changing App installation settings, commit `.ai-code-review.json` to your repository's **base branch**:

```json
{
  "enabled": true,
  "reviewProfile": "balanced",
  "enabledCategories": [
    "correctness",
    "security",
    "performance",
    "reliability",
    "maintainability",
    "testing",
    "api_design"
  ],
  "excludedPathPrefixes": ["docs/", "fixtures/"],
  "maxFiles": 25,
  "maxTotalChangedLines": 3000,
  "maxContextTokens": 20000,
  "maxInlineComments": 10,
  "allowLowSeverityInline": false,
  "failOnSeverity": "none"
}
```

Security invariants:

- `.ai-code-review.json` is always read from the PR's **base commit (`baseSha`)**, never from untrusted pull-request head branches (`headSha`).
- Repository config can narrow categories, exclude paths, opt out (`"enabled": false`), or lower size limits, but it cannot raise limits above operator ceilings or override an operator opt-out.
- Missing or malformed files are safely ignored.

---

## 4. Supported Languages & Limitations

- **Supported languages:** TypeScript, JavaScript, and Python.
- **Skipped by default:** Binary files, missing patches, lockfiles/vendor directories, build/generated outputs, oversized patches, and secret-bearing paths (e.g., `.env`, `*.pem`, `*.key`, `credentials.json`).
- **Large PRs:** Analyzed in bounded chunks prioritizing security-sensitive files. When size, token, cost, or call limits are reached, the Check Run is explicitly marked **Partial** and lists skipped/unanalyzed files.
- **No security guarantee:** Reviews are advisory and non-exhaustive; they complement human review and dedicated security tooling.

---

## 5. Privacy & External AI Data Processing Notice

- **No untrusted code execution:** Contributor code, tests, scripts, and package installations are **never executed**.
- **Ephemeral source handling:** Raw webhook payloads are not persisted. Source diffs are processed in memory and are not written to general application logs.
- **External AI processing:** Filtered, redacted diffs and minimal surrounding context are sent over HTTPS to the configured LLM provider (**OpenAI Responses API** with `store: false` and `tools: []` for MVP) solely to produce structured review findings. Secret-bearing paths are excluded before context fetching.
- **Retention & uninstall cleanup:** Finding metadata (no source snippets or code examples) and usage counters expire automatically via DynamoDB TTL (90 days). Per-installation spend buckets expire in 14 days. Uninstalling the App immediately blocks new work and triggers automated cleanup (see [DATA_RETENTION.md](./DATA_RETENTION.md)).

---

## 6. Support, Feedback & Vulnerability Reporting

- **False positives / noisy findings:** File an issue using the [False Positive Report template](../.github/ISSUE_TEMPLATE/false_positive.yml) (never paste secrets or private source code). Operators record triage labels with `npm run ops:finding-feedback`.
- **Bugs & feature requests:** Use the [Bug Report template](../.github/ISSUE_TEMPLATE/bug_report.yml), including `correlation_id` or `review_id` from logs/metadata if available.
- **Security vulnerabilities:** Follow the disclosure process in [SECURITY.md](../SECURITY.md).
