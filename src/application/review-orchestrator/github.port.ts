import type {
  ChangedFileRecord,
  CheckRunInput,
  CheckRunResult,
  PullRequestRef,
  PullRequestReviewInput,
  PullRequestReviewResult,
  PullRequestSnapshot,
  RepositoryFileContent,
  RepositoryFileRef,
} from '../../domain/review/context.types.js';

export interface PullRequestHeadState {
  readonly headSha: string;
  readonly state: 'open' | 'closed';
}

export interface GitHubClient {
  readonly maxFilesCapacity?: number | undefined;
  readonly getPullRequest: (input: PullRequestRef) => Promise<PullRequestSnapshot>;
  readonly getCurrentPullRequestHead: (input: PullRequestRef) => Promise<PullRequestHeadState>;
  readonly listChangedFiles: (input: PullRequestRef) => Promise<ChangedFileRecord[]>;
  readonly getFileContent: (input: RepositoryFileRef) => Promise<RepositoryFileContent | null>;
  readonly createOrUpdateCheckRun: (input: CheckRunInput) => Promise<CheckRunResult>;
  readonly createPullRequestReview: (
    input: PullRequestReviewInput,
  ) => Promise<PullRequestReviewResult>;
}
