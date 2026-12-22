import type { ReviewQueueMessage } from '../webhook/ports.js';
import type { InstallationStatus } from '../../domain/installation/types.js';
import type {
  PublicationOutcome,
  PublicationRecord,
  ReviewJobRecord,
  ReviewJobState,
} from '../../domain/review/types.js';

export interface JobTransitionInput {
  readonly reviewId: string;
  readonly from: ReviewJobState;
  readonly to: ReviewJobState;
  readonly updatedAt: string;
  readonly incrementAttempt?: boolean | undefined;
  readonly lastErrorCode?: string | undefined;
  readonly supersededBySha?: string | undefined;
  readonly checkRunId?: number | undefined;
  readonly installationId?: number | undefined;
}

export interface ReclaimStaleJobInput {
  readonly reviewId: string;
  readonly from: ReviewJobState;
  readonly staleBeforeIso: string;
  readonly updatedAt: string;
  readonly installationId?: number | undefined;
}

export type TransitionResult =
  | { readonly applied: true; readonly job: ReviewJobRecord }
  | { readonly applied: false; readonly reason: 'conflict' };

export interface RecordReplayMetadataInput {
  readonly reviewId: string;
  readonly replayedBy: string;
  readonly reason: string;
  readonly replayedAt: string;
}

export interface ReviewJobRepository {
  getById(reviewId: string): Promise<ReviewJobRecord | null>;
  getInstallationStatus(installationId: number): Promise<InstallationStatus | null>;
  isRepositoryEnabled?(installationId: number, repositoryId: number): Promise<boolean>;
  transition(input: JobTransitionInput): Promise<TransitionResult>;
  reclaimStaleJob?(input: ReclaimStaleJobInput): Promise<TransitionResult>;
  recordCheckRunId?(reviewId: string, checkRunId: number, updatedAt: string): Promise<void>;
  getPublication(reviewId: string, publicationVersion: string): Promise<PublicationRecord | null>;
  recordPublicationIfAbsent(record: PublicationRecord): Promise<'recorded' | 'already_published'>;
  recordReplayMetadata(input: RecordReplayMetadataInput): Promise<void>;
}

export interface PrFreshnessResult {
  readonly fresh: boolean;
  readonly currentHeadSha: string;
  readonly reason?: 'closed' | 'sha_changed' | undefined;
}

export type FetchContextResult =
  | { readonly status: 'ready'; readonly context: unknown }
  | { readonly status: 'skipped'; readonly reason: string };

export interface AnalyzeResult {
  readonly candidateFindingsCount: number;
  readonly analysis: unknown;
  readonly scannerDurationMs?: number | undefined;
  readonly aiDurationMs?: number | undefined;
  readonly promptVersion?: string | undefined;
}

export interface ValidateResult {
  readonly validFindingsCount: number;
  readonly outcome: PublicationOutcome;
  readonly validatedResult: unknown;
  readonly publishedFindingsCount?: number | undefined;
  readonly inlineFindingsCount?: number | undefined;
  readonly suppressedFindingsCount?: number | undefined;
}

export interface PublishResult {
  readonly outcome: PublicationOutcome;
  readonly checkRunId?: number | undefined;
  readonly githubReviewId?: number | undefined;
}

export interface ReviewPipeline {
  readonly checkPrFreshness: (message: ReviewQueueMessage) => Promise<PrFreshnessResult>;
  readonly fetchContext: (message: ReviewQueueMessage) => Promise<FetchContextResult>;
  readonly analyze: (input: {
    readonly message: ReviewQueueMessage;
    readonly context: unknown;
  }) => Promise<AnalyzeResult>;
  readonly validate: (input: {
    readonly message: ReviewQueueMessage;
    readonly analysis: unknown;
  }) => Promise<ValidateResult>;
  readonly publish: (input: {
    readonly message: ReviewQueueMessage;
    readonly validatedResult: unknown;
    readonly outcome: PublicationOutcome;
    readonly existingCheckRunId?: number | undefined;
    readonly onCheckRunCreated?: ((checkRunId: number) => Promise<void>) | undefined;
  }) => Promise<PublishResult>;
  readonly publishInProgressCheckRun?: (input: {
    readonly message: ReviewQueueMessage;
    readonly existingCheckRunId?: number | undefined;
  }) => Promise<{ readonly checkRunId: number }>;
  readonly publishSkippedCheckRun?: (input: {
    readonly message: ReviewQueueMessage;
    readonly reason: string;
    readonly existingCheckRunId?: number | undefined;
  }) => Promise<{ readonly checkRunId: number }>;
}
