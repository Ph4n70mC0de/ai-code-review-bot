import { sanitizeMarkdownText } from '../../domain/finding/output-sanitizer.js';
import type { FindingSeverity } from '../../domain/finding/types.js';
import type { EnrichedFinding } from '../../domain/policies/publication-policy.js';
import type { PreparedPullRequestContext } from '../../domain/review/context.types.js';
import type { LearningResource } from '../../schemas/learning-resource.schema.js';
import type { ExecuteAiReviewResult } from '../review-orchestrator/ai-review.service.js';
import type { ValidateAndSelectResult } from '../review-orchestrator/finding-validation.service.js';

export const CHECK_RUN_NAME = 'AI Code Review';
export const MAX_CHECK_RUN_TEXT_CHARS = 60_000;
export const MAX_INLINE_COMMENT_CHARS = 4_000;

export interface FormatCheckRunInput {
  readonly reviewProfileVersion: string;
  readonly context: PreparedPullRequestContext;
  readonly aiResult: ExecuteAiReviewResult;
  readonly validationResult: ValidateAndSelectResult;
  readonly extraLimitations?: readonly string[] | undefined;
}

export interface FormattedCheckRunOutput {
  readonly title: string;
  readonly summary: string;
  readonly text: string;
}

const SEVERITY_ORDER: readonly FindingSeverity[] = [
  'critical',
  'high',
  'medium',
  'low',
  'informational',
];

function sanitizeInlinePath(filePath: string): string {
  return filePath.replace(/[`\r\n]/g, '').slice(0, 300);
}

function capText(text: string, maxChars: number): string {
  if (text.length <= maxChars) {
    return text;
  }
  const suffix = '\n\n_[Truncated to fit GitHub output limit.]_';
  const fenceClose = '\n```';
  const initialLimit = Math.max(0, maxChars - suffix.length);
  let head = text.slice(0, initialLimit).trimEnd();
  const fenceCount = head.split('```').length - 1;
  if (fenceCount % 2 === 1) {
    const fencedLimit = Math.max(0, maxChars - suffix.length - fenceClose.length);
    const fencedHead = text.slice(0, fencedLimit).trimEnd();
    const fencedCount = fencedHead.split('```').length - 1;
    head = fencedCount % 2 === 1 ? `${fencedHead}${fenceClose}` : fencedHead;
  }
  return `${head}${suffix}`.slice(0, maxChars);
}

function confidenceLabel(confidence: number): 'high' | 'medium' | 'low' {
  if (confidence >= 0.85) {
    return 'high';
  }
  if (confidence >= 0.7) {
    return 'medium';
  }
  return 'low';
}

function formatLineRange(finding: EnrichedFinding): string {
  const safePath = sanitizeInlinePath(finding.path);
  return finding.line_start === finding.line_end
    ? `${safePath}:${String(finding.line_start)}`
    : `${safePath}:${String(finding.line_start)}-${String(finding.line_end)}`;
}

/**
 * Formats an individual inline pull-request review comment matching Section 14.2.
 */
export function formatInlineCommentBody(finding: EnrichedFinding): string {
  const cwePart = finding.cwe_id ? ` — ${finding.cwe_id}` : '';
  const sections: string[] = [
    `**[${finding.severity.toUpperCase()}] ${finding.title}${cwePart}**`,
    '',
    '**Why this matters**',
    `${finding.problem} ${finding.impact}`.trim(),
    '',
    '**Suggested improvement**',
    finding.recommendation,
  ];

  if (finding.code_example !== null) {
    sections.push('', '```', finding.code_example, '```');
  }

  if (finding.resources.length > 0) {
    sections.push('', '**Learn more**');
    for (const resource of finding.resources) {
      sections.push(`- [${resource.title}](${resource.url})`);
    }
  }

  sections.push(
    '',
    `_Confidence: ${confidenceLabel(finding.confidence)} (${finding.confidence.toFixed(2)}). Sources: ${finding.source.join(', ')}. This is an automated advisory; please verify against the surrounding application context._`,
  );

  return capText(sections.join('\n'), MAX_INLINE_COMMENT_CHARS);
}

/**
 * Formats the top-level body for the single consolidated Pull Request Review submission.
 */
export function formatConsolidatedReviewBody(input: {
  readonly publishedCount: number;
  readonly inlineCount: number;
  readonly summaryOnlyCount: number;
  readonly headSha: string;
  readonly isPartial: boolean;
}): string {
  const scopeLabel = input.isPartial ? 'partial review' : 'review';
  const shortSha = input.headSha.slice(0, 7);
  const summaryNote =
    input.summaryOnlyCount > 0
      ? ` ${String(input.summaryOnlyCount)} additional finding(s) appear only in the Check Run summary.`
      : '';

  return [
    `**${CHECK_RUN_NAME}** completed an advisory ${scopeLabel} for commit \`${shortSha}\` (${String(input.publishedCount)} finding(s) published; ${String(input.inlineCount)} inline).${summaryNote}`,
    '',
    `See the **${CHECK_RUN_NAME}** Check Run for full details, analysis scope, limitations, and curated learning resources. This review is automated and advisory; maintainers retain final merge authority.`,
  ].join('\n');
}

function buildCheckRunTitle(
  publishedCount: number,
  countsBySeverity: Readonly<Record<FindingSeverity, number>>,
  isPartial: boolean,
): string {
  const prefix = isPartial ? 'Partial review: ' : '';
  if (publishedCount === 0) {
    return isPartial ? 'Partial review: no publishable findings' : 'No publishable findings';
  }

  const parts: string[] = [];
  for (const severity of SEVERITY_ORDER) {
    const count = countsBySeverity[severity];
    if (count > 0) {
      parts.push(`${String(count)} ${severity}`);
    }
  }

  const label = publishedCount === 1 ? '1 finding' : `${String(publishedCount)} findings`;
  return parts.length > 0 ? `${prefix}${label} (${parts.join(', ')})` : `${prefix}${label}`;
}

function formatFindingSummarySection(findings: readonly EnrichedFinding[]): string {
  if (findings.length === 0) {
    return '_None._';
  }

  const blocks = findings.map((finding) => {
    const cwePart = finding.cwe_id ? ` (${finding.cwe_id})` : '';
    const placementLabel = finding.placement === 'inline' ? 'inline + summary' : 'summary only';
    const parts = [
      `### [${finding.severity.toUpperCase()}] ${finding.title}${cwePart}`,
      `- **Location:** \`${formatLineRange(finding)}\` (${finding.side}, ${placementLabel})`,
      `- **Category:** \`${finding.category}\` | **Confidence:** ${finding.confidence.toFixed(2)} | **Sources:** ${finding.source.join(', ')}`,
      `- **Evidence:** ${finding.evidence}`,
      `- **Why this matters:** ${finding.problem} ${finding.impact}`.trim(),
      `- **Recommendation:** ${finding.recommendation}`,
    ];
    if (finding.code_example !== null) {
      parts.push('', '```', finding.code_example, '```');
    }
    return parts.join('\n');
  });

  return blocks.join('\n\n');
}

function formatOtherFindingsByCategory(findings: readonly EnrichedFinding[]): string {
  if (findings.length === 0) {
    return '_None._';
  }
  const byCategory = new Map<string, EnrichedFinding[]>();
  for (const finding of findings) {
    const list = byCategory.get(finding.category) ?? [];
    list.push(finding);
    byCategory.set(finding.category, list);
  }
  const sections: string[] = [];
  for (const [category, items] of byCategory) {
    sections.push(`#### Category: \`${category}\``, '', formatFindingSummarySection(items));
  }
  return sections.join('\n');
}

function formatCategoryBreakdown(countsByCategory: Readonly<Record<string, number>>): string {
  const parts = Object.entries(countsByCategory)
    .filter(([, count]) => count > 0)
    .map(([category, count]) => `${category}: ${String(count)}`);
  return parts.length > 0 ? parts.join(', ') : 'none';
}

function collectDeduplicatedResources(findings: readonly EnrichedFinding[]): LearningResource[] {
  const seen = new Set<string>();
  const collected: LearningResource[] = [];

  for (const finding of findings) {
    for (const resource of finding.resources) {
      if (!seen.has(resource.id)) {
        seen.add(resource.id);
        collected.push(resource);
      }
    }
  }

  return collected;
}

/**
 * Formats a Check Run summary and detailed Markdown body matching Section 14.1.
 */
export function formatCheckRunOutput(input: FormatCheckRunInput): FormattedCheckRunOutput {
  const { validationResult, aiResult, context } = input;
  const published = validationResult.publishedFindings;
  const allLimitations = Array.from(
    new Set([
      ...context.partialReasons,
      ...aiResult.partialReasons,
      ...(input.extraLimitations ?? []),
    ]),
  );
  const isPartial =
    context.isPartial ||
    aiResult.status === 'partial' ||
    aiResult.abstained ||
    allLimitations.length > 0;

  const title = buildCheckRunTitle(published.length, validationResult.countsBySeverity, isPartial);

  const categoryBreakdown = formatCategoryBreakdown(validationResult.countsByCategory);
  const summary = capText(
    [
      `**Scope:** Reviewed ${String(context.files.length)} eligible file(s) (${String(context.totalChangedLines)} changed lines); skipped ${String(context.skippedFiles.length)} file(s).`,
      `**Outcome:** ${title}. Inline comments: ${String(validationResult.inlineFindings.length)}; summary-only: ${String(validationResult.summaryOnlyFindings.length)}.`,
      `**Categories:** ${categoryBreakdown}.`,
      isPartial
        ? `**Partial Analysis:** ${allLimitations.join(', ') || 'limitations recorded below'}.`
        : '**Analysis Status:** Completed within configured budgets.',
      '',
      '_Automated advisory review only — does not approve, block, or replace human maintainer review._',
    ].join('\n'),
    MAX_CHECK_RUN_TEXT_CHARS,
  );

  const highPriority = published.filter((f) => f.severity === 'critical' || f.severity === 'high');
  const otherFindings = published.filter((f) => f.severity !== 'critical' && f.severity !== 'high');

  const limitationLines: string[] = [];
  if (allLimitations.length > 0) {
    limitationLines.push(`- **Partial/limitation flags:** ${allLimitations.join(', ')}`);
  }
  if (aiResult.abstained && aiResult.abstentionReason) {
    limitationLines.push(
      `- **AI abstention:** ${sanitizeMarkdownText(aiResult.abstentionReason, 500)}`,
    );
  }
  if (aiResult.truncatedFilePaths.length > 0) {
    const safePaths = aiResult.truncatedFilePaths.map((p) => `\`${sanitizeInlinePath(p)}\``);
    limitationLines.push(`- **Prompt-budget truncated files:** ${safePaths.join(', ')}`);
  }
  if (context.skippedFiles.length > 0) {
    const skippedPreview = context.skippedFiles
      .slice(0, 20)
      .map((s) => `\`${sanitizeInlinePath(s.path)}\` (${s.reason})`)
      .join(', ');
    const remaining =
      context.skippedFiles.length > 20
        ? ` and ${String(context.skippedFiles.length - 20)} more`
        : '';
    limitationLines.push(
      `- **Skipped files (${String(context.skippedFiles.length)}):** ${skippedPreview}${remaining}`,
    );
  }
  if (validationResult.rejectedFindings.length > 0) {
    limitationLines.push(
      `- **Filtered invalid/ungrounded candidate findings:** ${String(validationResult.rejectedFindings.length)}`,
    );
  }
  if (validationResult.suppressedFindings.length > 0) {
    limitationLines.push(
      `- **Suppressed low-confidence/policy-excluded findings:** ${String(validationResult.suppressedFindings.length)}`,
    );
  }
  limitationLines.push(
    '- **Advisory guarantee:** Static and AI checks operate strictly on diff/source text without executing contributor code; this review is non-exhaustive.',
  );

  const uniqueResources = collectDeduplicatedResources(published);
  const resourceSection =
    uniqueResources.length > 0
      ? uniqueResources.map((r) => `- [${r.title}](${r.url}) — ${r.whyRelevant}`).join('\n')
      : '_No specific learning resources attached for this review._';

  const metadataLines = [
    `- **Analyzed Head SHA:** \`${context.snapshot.headSha}\``,
    `- **Review Profile Version:** \`${input.reviewProfileVersion}\``,
    `- **Prompt Version:** \`${aiResult.promptVersion}\``,
    `- **Learning Catalogue Version:** \`${validationResult.catalogueVersion}\``,
    `- **Static Scanner Status:** \`${aiResult.staticResult.status}\``,
    `- **AI Stage Status:** \`${aiResult.aiStatus}\`${aiResult.usage ? ` (\`${aiResult.usage.provider}/${aiResult.usage.model}\`, ${String(aiResult.usage.totalTokens)} tokens)` : ''}`,
    `- **Deduplicated Overlaps:** ${String(validationResult.mergedDuplicatesCount)}`,
  ];

  const text = capText(
    [
      '## Summary',
      '',
      sanitizeMarkdownText(aiResult.summary, 2000),
      '',
      '## High-priority findings',
      '',
      formatFindingSummarySection(highPriority),
      '',
      '## Other findings',
      '',
      formatOtherFindingsByCategory(otherFindings),
      '',
      '## Analysis limitations',
      '',
      ...limitationLines,
      '',
      '## Learning resources',
      '',
      resourceSection,
      '',
      '## Review metadata',
      '',
      ...metadataLines,
    ].join('\n'),
    MAX_CHECK_RUN_TEXT_CHARS,
  );

  return { title, summary, text };
}
