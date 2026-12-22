import {
  DEFAULT_FILE_FILTER_POLICY,
  type FileFilterPolicy,
  evaluateChangedFile,
} from '../../domain/policies/file-filter.js';
import type {
  ChangedFileRecord,
  PreparedPullRequestContext,
  PreparedReviewFile,
  PullRequestRef,
  SkippedFileRecord,
} from '../../domain/review/context.types.js';
import { type ParsedDiffPatch, parseUnifiedDiffPatch } from '../../domain/review/diff-parser.js';
import type { SupportedLanguage } from '../../shared/config.js';
import { AppError } from '../../shared/errors.js';
import type { Logger } from '../../shared/logger.js';
import type { ReviewQueueMessage } from '../webhook/ports.js';
import type { GitHubClient } from './github.port.js';

export interface PrContextBudgetPolicy {
  readonly maxFiles: number;
  readonly maxTotalChangedLines: number;
  readonly maxContextTokens: number;
  readonly surroundingContextLines: number;
}

export const DEFAULT_PR_CONTEXT_BUDGET: PrContextBudgetPolicy = {
  maxFiles: 30,
  maxTotalChangedLines: 4_000,
  maxContextTokens: 24_000,
  surroundingContextLines: 25,
};

export type PreparePrContextResult =
  | { readonly status: 'ready'; readonly context: PreparedPullRequestContext }
  | {
      readonly status: 'skipped';
      readonly reason: string;
      readonly skippedFiles: readonly SkippedFileRecord[];
    };

export interface PrContextServiceDeps {
  readonly githubClient: GitHubClient;
  readonly logger: Logger;
  readonly fileFilterPolicy?: FileFilterPolicy | undefined;
  readonly budgetPolicy?: PrContextBudgetPolicy | undefined;
  readonly includeRawContent?: boolean | undefined;
}

function parseRepositoryFullName(fullName: string): { owner: string; repo: string } {
  const parts = fullName.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new AppError({
      code: 'PR_CONTEXT_UNAVAILABLE',
      message: 'Invalid repository full name.',
    });
  }
  return { owner: parts[0], repo: parts[1] };
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

function extractSurroundingContext(
  fullContent: string,
  parsedDiff: ParsedDiffPatch,
  contextLines: number,
): string {
  if (parsedDiff.hunks.length === 0) {
    return fullContent.slice(0, 4_000);
  }

  const lines = fullContent.split(/\r?\n/);
  const includedRanges: Array<{ start: number; end: number }> = [];

  for (const hunk of parsedDiff.hunks) {
    const start = Math.max(1, hunk.newStart - contextLines);
    const end = Math.min(lines.length, hunk.newStart + hunk.newCount + contextLines);
    const prev = includedRanges[includedRanges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      includedRanges.push({ start, end });
    }
  }

  return includedRanges
    .map((range) => {
      const slice = lines
        .slice(range.start - 1, range.end)
        .map((line, idx) => `${String(range.start + idx)}: ${line}`);
      return slice.join('\n');
    })
    .join('\n...\n');
}

/**
 * Fetches, filters, prioritizes, and bounds pull-request diff and source context
 * without executing contributor code or fetching secret-bearing files.
 */
export class PrContextService {
  private readonly githubClient: GitHubClient;
  private readonly logger: Logger;
  private readonly fileFilterPolicy: FileFilterPolicy;
  private readonly budgetPolicy: PrContextBudgetPolicy;
  private readonly includeRawContent: boolean;

  constructor(deps: PrContextServiceDeps) {
    this.githubClient = deps.githubClient;
    this.logger = deps.logger;
    this.fileFilterPolicy = deps.fileFilterPolicy ?? DEFAULT_FILE_FILTER_POLICY;
    this.budgetPolicy = deps.budgetPolicy ?? DEFAULT_PR_CONTEXT_BUDGET;
    this.includeRawContent = deps.includeRawContent ?? false;
  }

  async prepareContext(
    message: ReviewQueueMessage,
    overrides?: {
      readonly fileFilterOverrides?: Partial<FileFilterPolicy> | undefined;
      readonly budgetOverrides?: Partial<PrContextBudgetPolicy> | undefined;
    },
  ): Promise<PreparePrContextResult> {
    const activeFileFilter: FileFilterPolicy = overrides?.fileFilterOverrides
      ? { ...this.fileFilterPolicy, ...overrides.fileFilterOverrides }
      : this.fileFilterPolicy;
    const activeBudget: PrContextBudgetPolicy = overrides?.budgetOverrides
      ? { ...this.budgetPolicy, ...overrides.budgetOverrides }
      : this.budgetPolicy;
    const { owner, repo } = parseRepositoryFullName(message.repositoryFullName);
    const ref: PullRequestRef = {
      installationId: message.installationId,
      owner,
      repo,
      pullNumber: message.pullNumber,
    };

    const snapshot = await this.githubClient.getPullRequest(ref);
    if (snapshot.state === 'closed') {
      return {
        status: 'skipped',
        reason: 'pull_request_closed',
        skippedFiles: [],
      };
    }

    if (snapshot.headSha !== message.headSha) {
      throw new AppError({
        code: 'PR_SUPERSEDED',
        message: `PR head changed from ${message.headSha} to ${snapshot.headSha}.`,
      });
    }

    const changedFiles = await this.githubClient.listChangedFiles(ref);
    const skippedFiles: SkippedFileRecord[] = [];
    const candidates: Array<{
      file: ChangedFileRecord;
      language: SupportedLanguage;
      priorityScore: number;
    }> = [];

    for (const file of changedFiles) {
      const evaluation = evaluateChangedFile(file, activeFileFilter);
      if (!evaluation.eligible) {
        skippedFiles.push({ path: file.filename, reason: evaluation.reason });
        continue;
      }
      candidates.push({
        file,
        language: evaluation.language,
        priorityScore: evaluation.priorityScore,
      });
    }

    if (candidates.length === 0) {
      return {
        status: 'skipped',
        reason: 'no_reviewable_files',
        skippedFiles,
      };
    }

    candidates.sort((a, b) => {
      if (b.priorityScore !== a.priorityScore) {
        return b.priorityScore - a.priorityScore;
      }
      return a.file.filename.localeCompare(b.file.filename);
    });

    const preparedFiles: PreparedReviewFile[] = [];
    const partialReasons = new Set<string>();
    let totalChangedLines = 0;
    let totalEstimatedTokens = 0;

    for (const candidate of candidates) {
      const { file, language, priorityScore } = candidate;
      if (preparedFiles.length >= activeBudget.maxFiles) {
        partialReasons.add('max_files_budget_exceeded');
        skippedFiles.push({ path: file.filename, reason: 'budget_exceeded' });
        continue;
      }

      const fileChangedLines = file.additions + file.deletions;
      if (
        preparedFiles.length > 0 &&
        totalChangedLines + fileChangedLines > activeBudget.maxTotalChangedLines
      ) {
        partialReasons.add('max_changed_lines_budget_exceeded');
        skippedFiles.push({ path: file.filename, reason: 'budget_exceeded' });
        continue;
      }

      let patch = file.patch ?? '';
      let parsedDiff = parseUnifiedDiffPatch(patch);
      const patchTokens = estimateTokens(patch);

      // Check patch token budget BEFORE calling getFileContent to avoid wasted GitHub API requests.
      if (
        preparedFiles.length > 0 &&
        totalEstimatedTokens + patchTokens > activeBudget.maxContextTokens
      ) {
        partialReasons.add('max_context_tokens_budget_exceeded');
        skippedFiles.push({ path: file.filename, reason: 'budget_exceeded' });
        continue;
      }

      const fetched = await this.githubClient.getFileContent({
        installationId: message.installationId,
        owner,
        repo,
        path: file.filename,
        ref: snapshot.headSha,
      });

      let surroundingContext = fetched
        ? extractSurroundingContext(
            fetched.content,
            parsedDiff,
            activeBudget.surroundingContextLines,
          )
        : null;

      let fileTokens = patchTokens + (surroundingContext ? estimateTokens(surroundingContext) : 0);

      // Shed surroundingContext before dropping the file if the patch alone fits within remaining budget.
      if (
        preparedFiles.length > 0 &&
        totalEstimatedTokens + fileTokens > activeBudget.maxContextTokens
      ) {
        surroundingContext = null;
        fileTokens = patchTokens;
      }

      if (
        preparedFiles.length > 0 &&
        totalEstimatedTokens + fileTokens > activeBudget.maxContextTokens
      ) {
        partialReasons.add('max_context_tokens_budget_exceeded');
        skippedFiles.push({ path: file.filename, reason: 'budget_exceeded' });
        continue;
      }

      // Enforce token budget even on the first file, reserving headroom for system prompt & metadata
      // and truncating strictly on complete line boundaries.
      const promptOverheadTokens = 1_500;
      const maxFirstFileTokens = Math.max(
        200,
        activeBudget.maxContextTokens - promptOverheadTokens,
      );
      if (preparedFiles.length === 0 && fileTokens > maxFirstFileTokens) {
        surroundingContext = null;
        partialReasons.add('first_file_truncated_to_budget');
        fileTokens = estimateTokens(patch);
        const maxPatchChars = Math.max(400, maxFirstFileTokens * 4);
        if (fileTokens > maxFirstFileTokens && patch.length > maxPatchChars) {
          const slice = patch.slice(0, maxPatchChars);
          const lastNewline = slice.lastIndexOf('\n');
          patch = lastNewline > 0 ? slice.slice(0, lastNewline) : slice;
          parsedDiff = parseUnifiedDiffPatch(patch);
          fileTokens = estimateTokens(patch);
        }
      }

      totalChangedLines += fileChangedLines;
      totalEstimatedTokens += fileTokens;

      preparedFiles.push({
        path: file.filename,
        ...(file.previousFilename !== undefined ? { previousPath: file.previousFilename } : {}),
        status: file.status,
        language,
        additions: file.additions,
        deletions: file.deletions,
        patch,
        parsedDiff,
        surroundingContext,
        ...(this.includeRawContent && fetched?.content !== undefined
          ? { rawContent: fetched.content }
          : {}),
        priorityScore,
        estimatedTokens: fileTokens,
      });
    }

    const truncationLimit = this.githubClient.maxFilesCapacity ?? 3_000;
    if (changedFiles.length >= truncationLimit) {
      partialReasons.add('changed_files_list_truncated');
    }

    const isPartial = partialReasons.size > 0;
    this.logger.info('Prepared pull request review context', {
      correlation_id: message.correlationId,
      review_id: message.reviewId,
      included_file_count: preparedFiles.length,
      skipped_file_count: skippedFiles.length,
      total_changed_lines: totalChangedLines,
      estimated_tokens: totalEstimatedTokens,
      is_partial: isPartial,
    });

    return {
      status: 'ready',
      context: {
        ref,
        snapshot,
        files: preparedFiles,
        skippedFiles,
        totalChangedLines,
        totalEstimatedTokens,
        isPartial,
        partialReasons: [...partialReasons],
      },
    };
  }
}
