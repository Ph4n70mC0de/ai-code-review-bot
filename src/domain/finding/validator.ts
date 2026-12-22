import { CandidateFindingSchema } from '../../schemas/finding.schema.js';
import type { SupportedLanguage } from '../../shared/config.js';
import type { PreparedPullRequestContext, PreparedReviewFile } from '../review/context.types.js';
import { areLinesInSameHunk, isCommentableDiffLine } from '../review/diff-parser.js';
import {
  sanitizeCodeExample,
  sanitizeMarkdownText,
  sanitizeSingleLineTitle,
} from './output-sanitizer.js';
import type { CandidateFinding } from './types.js';

export type FindingRejectionReason =
  | 'schema_invalid'
  | 'path_traversal_or_invalid'
  | 'path_not_in_pr'
  | 'unmapped_line_and_ungrounded_evidence'
  | 'weak_evidence';

export interface ValidatedFinding extends CandidateFinding {
  readonly inlineEligible: boolean;
  readonly language: SupportedLanguage;
  readonly locationDowngradeReason?: string | undefined;
}

export interface RejectedFindingRecord {
  readonly findingId: string | null;
  readonly path: string | null;
  readonly reason: FindingRejectionReason;
  readonly detail: string;
}

export interface ValidateFindingsResult {
  readonly validFindings: readonly ValidatedFinding[];
  readonly rejectedFindings: readonly RejectedFindingRecord[];
}

const EVIDENCE_MIN_LENGTH = 5;
const EVIDENCE_STOPWORDS = new Set([
  'added',
  'line',
  'lines',
  'changed',
  'code',
  'file',
  'pattern',
  'matches',
  'found',
  'return',
  'const',
  'export',
  'function',
  'async',
  'await',
  'import',
  'value',
  'input',
  'string',
  'number',
  'boolean',
  'result',
  'error',
  'config',
  'data',
  'item',
  'items',
  'object',
  'array',
  'from',
  'this',
  'that',
  'with',
  'user',
  'true',
  'false',
  'null',
  'type',
  'call',
  'name',
  'when',
  'into',
  'have',
  'uses',
  'used',
  'using',
  'where',
  'then',
  'else',
  'only',
  'also',
  'more',
  'some',
  'each',
  'most',
  'very',
  'just',
  'like',
  'make',
  'does',
  'will',
  'should',
  'could',
  'would',
  'might',
  'query',
  'parameter',
  'untrusted',
  'variable',
  'request',
  'response',
  'method',
  'class',
]);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hasWordMatch(haystack: string, token: string): boolean {
  const escaped = escapeRegExp(token);
  return new RegExp(`(?<![a-z0-9_$])${escaped}(?![a-z0-9_$])`, 'i').test(haystack);
}

function getTargetLineSnippet(
  file: PreparedReviewFile,
  lineStart: number,
  lineEnd: number,
  side: 'LEFT' | 'RIGHT',
): string {
  const matchedLines: string[] = [];
  for (const hunk of file.parsedDiff.hunks) {
    for (const line of hunk.lines) {
      const lineNum = side === 'LEFT' ? line.oldLineNumber : line.newLineNumber;
      if (lineNum !== null && lineNum >= lineStart - 1 && lineNum <= lineEnd + 1) {
        matchedLines.push(line.content);
      }
    }
  }
  return matchedLines.join('\n').toLowerCase();
}

function normalizeCandidatePath(rawPath: string): string | null {
  if (rawPath.includes('\0')) {
    return null;
  }

  let normalized = rawPath.trim().replace(/\\/g, '/');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }

  if (normalized.length === 0 || normalized.startsWith('/')) {
    return null;
  }

  const segments = normalized.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    return null;
  }

  return normalized;
}

function isEvidenceGroundedInFile(evidence: string, file: PreparedReviewFile): boolean {
  const cleanedPatch = file.patch.replace(/^[+\- ]/gm, '');
  const haystack = `${cleanedPatch}\n${file.surroundingContext ?? ''}`
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

  if (haystack.length === 0) {
    return false;
  }

  const normalizedEvidence = evidence.replace(/\s+/g, ' ').trim().toLowerCase();
  if (normalizedEvidence.length >= 8 && haystack.includes(normalizedEvidence)) {
    return true;
  }

  const tokens = normalizedEvidence
    .split(/[^a-z0-9_$.]+/)
    .filter((token) => token.length >= 4 && !EVIDENCE_STOPWORDS.has(token));

  return tokens.some((token) => hasWordMatch(haystack, token));
}

function isEvidenceGroundedInTargetLines(
  evidence: string,
  file: PreparedReviewFile,
  lineStart: number,
  lineEnd: number,
  side: 'LEFT' | 'RIGHT',
): boolean {
  const snippet = getTargetLineSnippet(file, lineStart, lineEnd, side);
  if (snippet.length === 0) {
    return false;
  }
  const tokens = evidence
    .toLowerCase()
    .split(/[^a-z0-9_$]+/)
    .filter((token) => token.length >= 2 && !EVIDENCE_STOPWORDS.has(token));
  return tokens.some((token) => hasWordMatch(snippet, token));
}

function sanitizeFindingFields(
  finding: CandidateFinding,
  normalizedPath: string,
): CandidateFinding {
  return {
    ...finding,
    path: normalizedPath,
    title: sanitizeSingleLineTitle(finding.title, 200),
    evidence: sanitizeMarkdownText(finding.evidence, 1000),
    problem: sanitizeMarkdownText(finding.problem, 1000),
    impact: sanitizeMarkdownText(finding.impact, 1000),
    recommendation: sanitizeMarkdownText(finding.recommendation, 1500),
    code_example: sanitizeCodeExample(finding.code_example, 2000),
  };
}

/**
 * Validates candidate findings against schema, safe PR file membership, diff-line
 * mapping (downgrading outside-hunk grounded findings to summary-only), and sanitization rules.
 */
export function validateCandidateFindings(
  candidates: readonly unknown[],
  context: PreparedPullRequestContext,
): ValidateFindingsResult {
  const filesByPath = new Map<string, PreparedReviewFile>();
  for (const file of context.files) {
    filesByPath.set(file.path, file);
  }

  const validFindings: ValidatedFinding[] = [];
  const rejectedFindings: RejectedFindingRecord[] = [];

  for (const rawCandidate of candidates) {
    const parsed = CandidateFindingSchema.safeParse(rawCandidate);
    if (!parsed.success) {
      rejectedFindings.push({
        findingId: null,
        path: null,
        reason: 'schema_invalid',
        detail: parsed.error.issues[0]?.message ?? 'Candidate finding failed schema validation.',
      });
      continue;
    }

    const candidate = parsed.data;
    const normalizedPath = normalizeCandidatePath(candidate.path);
    if (normalizedPath === null) {
      rejectedFindings.push({
        findingId: candidate.finding_id,
        path: candidate.path,
        reason: 'path_traversal_or_invalid',
        detail: 'Path is invalid or attempts directory traversal.',
      });
      continue;
    }

    const file = filesByPath.get(normalizedPath);
    if (!file) {
      rejectedFindings.push({
        findingId: candidate.finding_id,
        path: normalizedPath,
        reason: 'path_not_in_pr',
        detail: 'Path does not belong to the analyzed PR file set.',
      });
      continue;
    }

    if (candidate.evidence.trim().length < EVIDENCE_MIN_LENGTH) {
      rejectedFindings.push({
        findingId: candidate.finding_id,
        path: normalizedPath,
        reason: 'weak_evidence',
        detail: 'Evidence text is too short to substantiate the finding.',
      });
      continue;
    }

    const startCommentable = isCommentableDiffLine(
      file.parsedDiff,
      candidate.line_start,
      candidate.side,
    );
    const endCommentable = isCommentableDiffLine(
      file.parsedDiff,
      candidate.line_end,
      candidate.side,
    );
    const sameHunk =
      candidate.line_start === candidate.line_end
        ? startCommentable
        : areLinesInSameHunk(
            file.parsedDiff,
            candidate.line_start,
            candidate.line_end,
            candidate.side,
          );
    const inlineEligible = startCommentable && endCommentable && sameHunk;

    const evidenceGrounded = isEvidenceGroundedInFile(candidate.evidence, file);
    if (!inlineEligible && !evidenceGrounded) {
      rejectedFindings.push({
        findingId: candidate.finding_id,
        path: normalizedPath,
        reason: 'unmapped_line_and_ungrounded_evidence',
        detail: 'Target lines are outside the diff hunk and evidence could not be grounded.',
      });
      continue;
    }

    const isAiOnlyHighImpact =
      !candidate.source.includes('static-analysis') &&
      (candidate.severity === 'critical' || candidate.severity === 'high');
    if (isAiOnlyHighImpact) {
      const targetGrounded =
        inlineEligible &&
        isEvidenceGroundedInTargetLines(
          candidate.evidence,
          file,
          candidate.line_start,
          candidate.line_end,
          candidate.side,
        );
      if (!evidenceGrounded && !targetGrounded) {
        rejectedFindings.push({
          findingId: candidate.finding_id,
          path: normalizedPath,
          reason: 'weak_evidence',
          detail:
            'High/critical AI finding requires evidence grounded in the changed file or target lines.',
        });
        continue;
      }
    }

    const sanitized = sanitizeFindingFields(candidate, normalizedPath);
    if (sanitized.title.length === 0 || sanitized.evidence.length === 0) {
      rejectedFindings.push({
        findingId: candidate.finding_id,
        path: normalizedPath,
        reason: 'weak_evidence',
        detail: 'Finding text became empty after sanitization.',
      });
      continue;
    }

    const downgradeReason =
      startCommentable && endCommentable && !sameHunk
        ? 'lines_span_multiple_hunks'
        : 'line_outside_diff_hunk';

    const validated: ValidatedFinding = inlineEligible
      ? {
          ...sanitized,
          inlineEligible: true,
          language: file.language,
        }
      : {
          ...sanitized,
          inlineEligible: false,
          language: file.language,
          locationDowngradeReason: downgradeReason,
        };

    validFindings.push(validated);
  }

  return {
    validFindings,
    rejectedFindings,
  };
}
