import type { Finding, RepositoryConfig, Severity } from '@acrb/schemas';
import { isAtLeast, severityRank } from '@acrb/schemas';
import type { ChangedFile } from '@acrb/review-domain';
import { matchesGlob as matchGlob } from '@acrb/review-domain';

export { matchesGlob as matchGlob } from '@acrb/review-domain';

/**
 * Computes a deduplication fingerprint for a finding. Two findings with the
 * same fingerprint are considered duplicates and one is suppressed.
 *
 * The fingerprint is based on ruleId + filePath + line range, which is stable
 * across PR updates as long as the finding applies to the same code location.
 */
export function findingFingerprint(finding: Finding): string {
  const parts = [
    finding.ruleId,
    finding.filePath,
    String(finding.startLine),
    String(finding.endLine),
  ];
  return parts.join(':');
}

/**
 * Two findings overlap when they target the same file and their line ranges
 * intersect. Used to merge redundant findings.
 */
export function rangesOverlap(a: Finding, b: Finding): boolean {
  if (a.filePath !== b.filePath) return false;
  return a.startLine <= b.endLine && b.startLine <= a.endLine;
}

export interface PolicyOptions {
  /** Minimum severity for a finding to be published. */
  severityThreshold: Severity;
  /** Minimum confidence for a finding to be published. */
  confidenceThreshold: number;
  /** Maximum number of findings to publish per PR. */
  maxComments: number;
  /** If true, only findings on changed lines are kept. */
  changedOnly: boolean;
}

export interface ApplyPolicyResult {
  findings: Finding[];
  /** Fingerprints of dropped duplicates, for metrics. */
  deduplicated: number;
  /** Number of findings dropped due to severity/threshold. */
  filtered: number;
  /** Number of findings dropped due to the comment cap. */
  truncated: number;
}

/**
 * Applies repository policy to a list of findings:
 *
 * 1. Filters by severity threshold.
 * 2. Filters by confidence threshold.
 * 3. Filters out findings on unchanged files when `changedOnly` is set.
 * 4. Filters out findings in ignored paths.
 * 5. Assigns fingerprints and deduplicates.
 * 6. Merges overlapping findings (keeps the higher-confidence one).
 * 7. Caps the total number of findings.
 *
 * The function is pure â€” given the same inputs it always produces the same
 * output. Idempotency is critical for re-reviews on PR updates.
 */
export function applyPolicy(
  findings: Finding[],
  options: PolicyOptions,
  changedFiles: ChangedFile[],
  ignoredPaths: readonly string[] = [],
): ApplyPolicyResult {
  const changedFilePaths = new Set(changedFiles.map((f) => f.filename));

  // Pass 1 â€” threshold and path filtering.
  const filtered: Finding[] = [];
  let filteredCount = 0;

  for (const finding of findings) {
    if (!isAtLeast(finding.severity, options.severityThreshold)) {
      filteredCount++;
      continue;
    }

    if (finding.confidence < options.confidenceThreshold) {
      filteredCount++;
      continue;
    }

    if (options.changedOnly && !changedFilePaths.has(finding.filePath)) {
      filteredCount++;
      continue;
    }

    if (ignoredPaths.length > 0 && matchGlob(finding.filePath, ignoredPaths)) {
      filteredCount++;
      continue;
    }

    filtered.push({ ...finding });
  }

  // Pass 2 â€” assign fingerprints and deduplicate.
  const deduped: Finding[] = [];
  const seen = new Set<string>();
  let dedupedCount = 0;

  // Sort by confidence descending so the strongest finding survives.
  filtered.sort((a, b) => b.confidence - a.confidence);

  for (const finding of filtered) {
    const fp = findingFingerprint(finding);
    if (seen.has(fp)) {
      dedupedCount++;
      continue;
    }
    seen.add(fp);
    deduped.push({ ...finding, fingerprint: fp });
  }

  // Pass 3 â€” merge overlapping findings (keep the higher-confidence one).
  const merged: Finding[] = [];
  for (const finding of deduped) {
    const overlapping = merged.find((m) => rangesOverlap(m, finding));
    if (overlapping && overlapping.confidence < finding.confidence) {
      const idx = merged.findIndex((m) => m === overlapping);
      merged[idx] = { ...finding, fingerprint: findingFingerprint(finding) };
    } else if (!overlapping) {
      merged.push(finding);
    }
    // If overlapping and existing is higher confidence, drop the new one.
  }

  // Pass 4 â€” sort by severity then confidence, then cap.
  merged.sort((a, b) => {
    const severityDiff = severityRank(b.severity) - severityRank(a.severity);
    if (severityDiff !== 0) return severityDiff;
    return b.confidence - a.confidence;
  });

  let truncatedCount = 0;
  const capped = merged.slice(0, options.maxComments);
  truncatedCount = Math.max(0, merged.length - options.maxComments);

  return {
    findings: capped,
    deduplicated: dedupedCount,
    filtered: filteredCount,
    truncated: truncatedCount,
  };
}

/** Applies policy using a RepositoryConfig, deriving options from it. */
export function applyRepositoryPolicy(
  findings: Finding[],
  config: RepositoryConfig,
  changedFiles: ChangedFile[],
): ApplyPolicyResult {
  return applyPolicy(
    findings,
    {
      severityThreshold: config.review.severity_threshold,
      confidenceThreshold: config.review.confidence_threshold ?? 0.7,
      maxComments: config.review.max_comments,
      changedOnly: true,
    },
    changedFiles,
    config.paths.ignore,
  );
}
