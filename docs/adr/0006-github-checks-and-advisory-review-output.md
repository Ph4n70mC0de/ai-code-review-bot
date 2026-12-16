# ADR-0006: GitHub Checks API and Advisory Pull Request Review Output

- **Status:** Accepted
- **Date:** 2026-12-16

## Context

The bot needs to surface review summaries, partial-analysis disclosures, and exact changed-line recommendations directly inside GitHub without blocking maintainers' merge authority or spamming dozens of disconnected review emails.

## Decision

Publish each completed analysis as one **GitHub Check Run** named `AI Code Review` (summary, severity/category counts, findings overview, limitations, learning resources, metadata) paired with **at most one consolidated advisory Pull Request Review (`event: 'COMMENT'`)** carrying validated inline comments on changed diff lines.

## Alternatives Considered

- **Check Run only:** Prevents inline code-line navigation for critical/high findings inside the GitHub Files Changed view.
- **`REQUEST_CHANGES` or `APPROVE` reviews:** Violates MVP human-authority boundaries and risks false-positive merge blocks or unsafe auto-approvals.
- **Standalone PR issue comments:** Clutters PR timelines, cannot anchor to exact diff lines, and produces notification noise across commits.

## Consequences

- `GitHubReviewPublisher` updates the Check Run in-place to `PARTIAL` summary-only mode if GitHub returns HTTP 422 on inline line coordinates.
- Stale commits are protected by verifying `getCurrentPullRequestHead` immediately before publishing.

## Security Considerations

- Inline comments and Check Run prose are sanitized against HTML/Markdown injection, uncurated external URLs, and code-fence breakouts before submission.

## Reconsideration Triggers

- Maintainers request an optional policy mode to gate merges via Check Run `failure` conclusion (`failOnSeverity`) or interactive inline patch suggestions in a post-MVP phase.
