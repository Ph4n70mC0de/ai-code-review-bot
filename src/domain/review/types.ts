export type ReviewJobState =
  | 'RECEIVED'
  | 'QUEUED'
  | 'FETCHING_CONTEXT'
  | 'ANALYZING'
  | 'VALIDATING'
  | 'PUBLISHING'
  | 'COMPLETED'
  | 'COMPLETED_NO_FINDINGS'
  | 'PARTIAL'
  | 'SUPERSEDED'
  | 'IGNORED'
  | 'DUPLICATE'
  | 'SKIPPED'
  | 'FAILED_RETRYABLE'
  | 'FAILED_PERMANENT'
  | 'CANCELLED';

export type PublicationOutcome = 'COMPLETED' | 'COMPLETED_NO_FINDINGS' | 'PARTIAL';

export interface OperatorReplayMetadata {
  readonly replayedBy: string;
  readonly reason: string;
  readonly replayedAt: string;
}

export interface ReviewJobRecord {
  readonly reviewId: string;
  readonly deliveryId: string;
  readonly correlationId: string;
  readonly installationId: number;
  readonly repositoryId: number;
  readonly repositoryFullName: string;
  readonly pullNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly reviewProfileVersion: string;
  readonly status: ReviewJobState;
  readonly attemptCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastErrorCode?: string | undefined;
  readonly supersededBySha?: string | undefined;
  readonly checkRunId?: number | undefined;
  readonly replayMetadata?: OperatorReplayMetadata | undefined;
}

export interface PublicationRecord {
  readonly reviewId: string;
  readonly publicationVersion: string;
  readonly headSha: string;
  readonly outcome: PublicationOutcome;
  readonly publishedAt: string;
  readonly checkRunId?: number | undefined;
  readonly githubReviewId?: number | undefined;
}
