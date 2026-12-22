import type { SupportedLanguage } from '../../shared/config.js';
import type { SkippedFileReason } from '../policies/file-filter.js';
import type { DiffSide, ParsedDiffPatch } from './diff-parser.js';

export interface PullRequestRef {
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  readonly pullNumber: number;
}

export interface RepositoryFileRef {
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  readonly path: string;
  readonly ref: string;
}

export interface PullRequestSnapshot {
  readonly number: number;
  readonly title: string;
  readonly body: string | null;
  readonly state: 'open' | 'closed';
  readonly draft: boolean;
  readonly baseRef: string;
  readonly baseSha: string;
  readonly headRef: string;
  readonly headSha: string;
  readonly authorLogin: string | null;
}

export interface ChangedFileRecord {
  readonly filename: string;
  readonly previousFilename?: string | undefined;
  readonly status:
    'added' | 'modified' | 'removed' | 'renamed' | 'copied' | 'changed' | 'unchanged';
  readonly additions: number;
  readonly deletions: number;
  readonly patch?: string | undefined;
}

export interface RepositoryFileContent {
  readonly path: string;
  readonly content: string;
  readonly sizeBytes: number;
}

export interface SkippedFileRecord {
  readonly path: string;
  readonly reason: SkippedFileReason;
}

export interface PreparedReviewFile {
  readonly path: string;
  readonly previousPath?: string | undefined;
  readonly status: ChangedFileRecord['status'];
  readonly language: SupportedLanguage;
  readonly additions: number;
  readonly deletions: number;
  readonly patch: string;
  readonly parsedDiff: ParsedDiffPatch;
  readonly surroundingContext: string | null;
  readonly rawContent?: string | undefined;
  readonly priorityScore: number;
  readonly estimatedTokens: number;
}

export interface PreparedPullRequestContext {
  readonly ref: PullRequestRef;
  readonly snapshot: PullRequestSnapshot;
  readonly files: readonly PreparedReviewFile[];
  readonly skippedFiles: readonly SkippedFileRecord[];
  readonly totalChangedLines: number;
  readonly totalEstimatedTokens: number;
  readonly isPartial: boolean;
  readonly partialReasons: readonly string[];
}

export interface CheckRunInput {
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  readonly headSha: string;
  readonly name: string;
  readonly status: 'queued' | 'in_progress' | 'completed';
  readonly conclusion?: 'success' | 'neutral' | 'failure' | undefined;
  readonly title: string;
  readonly summary: string;
  readonly text?: string | undefined;
  readonly checkRunId?: number | undefined;
}

export interface CheckRunResult {
  readonly checkRunId: number;
  readonly htmlUrl?: string | undefined;
}

export interface PullRequestReviewCommentInput {
  readonly path: string;
  readonly line: number;
  readonly side: DiffSide;
  readonly startLine?: number | undefined;
  readonly startSide?: DiffSide | undefined;
  readonly body: string;
}

export interface PullRequestReviewInput {
  readonly installationId: number;
  readonly owner: string;
  readonly repo: string;
  readonly pullNumber: number;
  readonly commitId: string;
  readonly body: string;
  readonly event: 'COMMENT';
  readonly comments: readonly PullRequestReviewCommentInput[];
}

export interface PullRequestReviewResult {
  readonly reviewId: number;
  readonly htmlUrl?: string | undefined;
}
