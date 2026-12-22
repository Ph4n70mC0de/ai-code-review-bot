import type { CandidateFinding } from '../../domain/finding/types.js';
import type {
  PreparedPullRequestContext,
  PreparedReviewFile,
} from '../../domain/review/context.types.js';
import { getReviewPromptDefinition } from '../../prompts/prompt-versions.js';
import { AppError } from '../../shared/errors.js';
import { redactUntrustedText } from '../../shared/redaction.js';

export const DEFAULT_MAX_INPUT_TOKENS = 24_000;
const MAX_PR_BODY_CHARS = 1500;
const MAX_STATIC_SIGNALS_IN_PROMPT = 25;
const MAX_SIGNAL_TITLE_CHARS = 140;
const MAX_SIGNAL_EVIDENCE_CHARS = 240;
const DELIMITER_BREAKOUT_PATTERN =
  /<(\/?(?:untrusted_pr_data|static_analysis_signals|previous_invalid_output))/gi;

export interface BuildReviewPromptInput {
  readonly context: PreparedPullRequestContext;
  readonly staticFindings?: readonly CandidateFinding[] | undefined;
  readonly promptVersion?: string | undefined;
  readonly maxInputTokens?: number | undefined;
}

export interface BuiltReviewPrompt {
  readonly promptVersion: string;
  readonly promptSha256: string;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly estimatedInputTokens: number;
  readonly includedFilePaths: readonly string[];
  readonly truncatedFilePaths: readonly string[];
  readonly droppedContextFilePaths: readonly string[];
  readonly redactedFieldCount: number;
}

interface SanitizedFileEntry {
  readonly path: string;
  readonly language: PreparedReviewFile['language'];
  readonly status: PreparedReviewFile['status'];
  readonly priorityScore: number;
  readonly patch: string;
  readonly surroundingContext: string | null;
}

interface SanitizedStaticSignal {
  readonly path: string;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly ruleId: string;
  readonly severity: string;
  readonly cweId: string;
  readonly title: string;
  readonly evidence: string;
}

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/**
 * Neutralizes XML-like delimiter tags inside untrusted text so PR content cannot
 * close `<untrusted_pr_data>` or `<static_analysis_signals>` containers.
 */
export function neutralizeTrustBoundaryTags(input: string): string {
  return input.replace(DELIMITER_BREAKOUT_PATTERN, '&lt;$1');
}

function sanitizeUntrustedField(raw: string, redactionTracker: { count: number }): string {
  const redaction = redactUntrustedText(raw);
  if (redaction.redacted) {
    redactionTracker.count += 1;
  }
  return neutralizeTrustBoundaryTags(redaction.text);
}

function formatStaticSignals(
  signals: readonly SanitizedStaticSignal[],
  includedPaths: ReadonlySet<string>,
  maxSignals: number = MAX_STATIC_SIGNALS_IN_PROMPT,
): string {
  const relevant = signals.filter((s) => includedPaths.has(s.path)).slice(0, maxSignals);
  if (relevant.length === 0) {
    return '<static_analysis_signals>\nNone.\n</static_analysis_signals>';
  }

  const lines = relevant.map(
    (signal) =>
      `- [${signal.severity.toUpperCase()}] (${signal.ruleId}) ${signal.path}:${String(signal.lineStart)}-${String(signal.lineEnd)} cwe=${signal.cweId} | ${signal.title.slice(0, MAX_SIGNAL_TITLE_CHARS)} | evidence: ${signal.evidence.slice(0, MAX_SIGNAL_EVIDENCE_CHARS)}`,
  );

  return ['<static_analysis_signals>', ...lines, '</static_analysis_signals>'].join('\n');
}

function renderUserPrompt(input: {
  owner: string;
  repo: string;
  pullNumber: number;
  baseRef: string;
  headRef: string;
  headSha: string;
  title: string;
  body: string;
  entries: readonly SanitizedFileEntry[];
  droppedContextPaths: ReadonlySet<string>;
  truncatedPaths: readonly string[];
  staticSignals: readonly SanitizedStaticSignal[];
}): string {
  const includedPaths = new Set(input.entries.map((e) => e.path));

  const fileBlocks = input.entries.map((entry) => {
    const contextSection =
      entry.surroundingContext !== null && !input.droppedContextPaths.has(entry.path)
        ? `\nSurrounding context:\n${entry.surroundingContext}`
        : '';

    return [
      `### File: ${entry.path} (${entry.language}, ${entry.status})`,
      'Diff:',
      entry.patch,
      contextSection,
    ]
      .filter((part) => part.length > 0)
      .join('\n');
  });

  const truncationNotice =
    input.truncatedPaths.length > 0
      ? `Truncated files due to token budget (${String(input.truncatedPaths.length)}): ${input.truncatedPaths.join(', ')}`
      : 'Truncated files due to token budget: none';

  const untrustedBlock = [
    '<untrusted_pr_data>',
    `Repository: ${input.owner}/${input.repo}`,
    `Pull request: #${String(input.pullNumber)}`,
    `Base -> Head: ${input.baseRef} -> ${input.headRef} (${input.headSha})`,
    `PR Title: ${input.title}`,
    `PR Body: ${input.body || '(empty)'}`,
    truncationNotice,
    '',
    'Changed Files:',
    ...fileBlocks,
    '</untrusted_pr_data>',
  ].join('\n');

  const staticSignals = formatStaticSignals(input.staticSignals, includedPaths);

  return [
    'Review the pull request data below and return JSON matching the schema.',
    '',
    untrustedBlock,
    '',
    staticSignals,
  ].join('\n');
}

/**
 * Builds a prompt strictly separating trusted instructions from untrusted PR data
 * while redacting secrets, escaping delimiter tags, and enforcing token budgets.
 */
export function buildReviewPrompt(input: BuildReviewPromptInput): BuiltReviewPrompt {
  const promptDef = getReviewPromptDefinition(input.promptVersion);
  const maxInputTokens = input.maxInputTokens ?? DEFAULT_MAX_INPUT_TOKENS;
  const staticFindings = input.staticFindings ?? [];
  const redactionTracker = { count: 0 };

  const sanitizedOwner = sanitizeUntrustedField(input.context.ref.owner, redactionTracker);
  const sanitizedRepo = sanitizeUntrustedField(input.context.ref.repo, redactionTracker);
  const sanitizedBaseRef = sanitizeUntrustedField(input.context.snapshot.baseRef, redactionTracker);
  const sanitizedHeadRef = sanitizeUntrustedField(input.context.snapshot.headRef, redactionTracker);
  const sanitizedTitle = sanitizeUntrustedField(input.context.snapshot.title, redactionTracker);
  const fullSanitizedBody = sanitizeUntrustedField(
    input.context.snapshot.body ?? '',
    redactionTracker,
  );

  // Order files by descending priorityScore while preserving original relative order on ties.
  const sortedFiles = [...input.context.files].sort((a, b) => b.priorityScore - a.priorityScore);
  const sanitizedEntries: SanitizedFileEntry[] = sortedFiles.map((file) => ({
    path: sanitizeUntrustedField(file.path, redactionTracker),
    language: file.language,
    status: file.status,
    priorityScore: file.priorityScore,
    patch: sanitizeUntrustedField(file.patch, redactionTracker),
    surroundingContext:
      file.surroundingContext !== null
        ? sanitizeUntrustedField(file.surroundingContext, redactionTracker)
        : null,
  }));

  const sanitizedSignals: SanitizedStaticSignal[] = staticFindings.map((finding) => ({
    path: sanitizeUntrustedField(finding.path, redactionTracker),
    lineStart: finding.line_start,
    lineEnd: finding.line_end,
    ruleId: finding.rule_id ?? 'static',
    severity: finding.severity,
    cweId: finding.cwe_id ?? 'none',
    title: sanitizeUntrustedField(finding.title, redactionTracker),
    evidence: sanitizeUntrustedField(finding.evidence, redactionTracker),
  }));

  let activeBody = fullSanitizedBody;
  const activeEntries = [...sanitizedEntries];
  const droppedContextSet = new Set<string>();
  const droppedContextFilePaths: string[] = [];
  const truncatedFilePaths: string[] = [];

  const renderAndEstimate = (): { userPrompt: string; totalTokens: number } => {
    const userPrompt = renderUserPrompt({
      owner: sanitizedOwner,
      repo: sanitizedRepo,
      pullNumber: input.context.ref.pullNumber,
      baseRef: sanitizedBaseRef,
      headRef: sanitizedHeadRef,
      headSha: input.context.snapshot.headSha,
      title: sanitizedTitle,
      body: activeBody,
      entries: activeEntries,
      droppedContextPaths: droppedContextSet,
      truncatedPaths: truncatedFilePaths,
      staticSignals: sanitizedSignals,
    });
    const totalTokens = estimateTokens(promptDef.systemPrompt) + estimateTokens(userPrompt);
    return { userPrompt, totalTokens };
  };

  let current = renderAndEstimate();

  // 1. Truncate PR body if over budget.
  if (current.totalTokens > maxInputTokens && activeBody.length > MAX_PR_BODY_CHARS) {
    activeBody = `${activeBody.slice(0, MAX_PR_BODY_CHARS)}\n[PR body truncated]`;
    current = renderAndEstimate();
  }

  // 2. Drop surroundingContext starting from the lowest-priority files.
  if (current.totalTokens > maxInputTokens) {
    for (let i = activeEntries.length - 1; i >= 0 && current.totalTokens > maxInputTokens; i -= 1) {
      const entry = activeEntries[i];
      if (entry && entry.surroundingContext !== null && !droppedContextSet.has(entry.path)) {
        droppedContextSet.add(entry.path);
        droppedContextFilePaths.push(entry.path);
        current = renderAndEstimate();
      }
    }
  }

  // 3. Drop lowest-priority files if still over budget.
  while (current.totalTokens > maxInputTokens && activeEntries.length > 0) {
    const removed = activeEntries.pop();
    if (removed) {
      truncatedFilePaths.push(removed.path);
      current = renderAndEstimate();
    }
  }

  if (
    current.totalTokens > maxInputTokens ||
    (sanitizedEntries.length > 0 && activeEntries.length === 0)
  ) {
    throw new AppError({
      code: 'BUDGET_EXCEEDED',
      message: `Prompt input token budget (${String(maxInputTokens)}) cannot accommodate review context.`,
      metadata: {
        maxInputTokens,
        estimatedTokens: current.totalTokens,
        totalFiles: sanitizedEntries.length,
      },
    });
  }

  return {
    promptVersion: promptDef.version,
    promptSha256: promptDef.sha256,
    systemPrompt: promptDef.systemPrompt,
    userPrompt: current.userPrompt,
    estimatedInputTokens: current.totalTokens,
    includedFilePaths: activeEntries.map((e) => e.path),
    truncatedFilePaths,
    droppedContextFilePaths,
    redactedFieldCount: redactionTracker.count,
  };
}
