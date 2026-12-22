import type {
  InstallationRecord,
  InstallationStatus,
  RepositoryInstallationRef,
} from '../../domain/installation/types.js';

export interface WebhookSecretProvider {
  getWebhookSecret(): Promise<string>;
}

export interface EnqueueReviewInput {
  readonly deliveryId: string;
  readonly eventType: string;
  readonly action: string;
  readonly correlationId: string;
  readonly reviewId: string;
  readonly outboxId: string;
  readonly installationId: number;
  readonly repositoryId: number;
  readonly repositoryFullName: string;
  readonly pullNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly reviewProfileVersion: string;
  readonly receivedAt: string;
  readonly deliveryTtlEpochSeconds: number;
  readonly checkRunId?: number | undefined;
  readonly publicationVersion?: string | undefined;
}

export interface RecordDeliveryOnlyInput {
  readonly deliveryId: string;
  readonly eventType: string;
  readonly action: string;
  readonly receivedAt: string;
  readonly ttlEpochSeconds: number;
}

export interface RecordDeliveryAndEnqueueResult {
  readonly status: 'created' | 'duplicate';
  readonly reviewId: string;
  readonly outboxId: string;
}

export interface CancelPullRequestJobsInput {
  readonly installationId: number;
  readonly repositoryId: number;
  readonly pullNumber: number;
  readonly reason: string;
  readonly updatedAt: string;
}

export interface UpdateInstallationRepositoriesInput {
  readonly installationId: number;
  readonly added: readonly RepositoryInstallationRef[];
  readonly removed: readonly RepositoryInstallationRef[];
  readonly updatedAt: string;
}

export interface WebhookIngestionRepository {
  getInstallationStatus(installationId: number): Promise<InstallationStatus | null>;
  hasDelivery?(deliveryId: string): Promise<boolean>;
  isRepositoryEnabled?(installationId: number, repositoryId: number): Promise<boolean>;
  isRepositoryConfigEnabled?(installationId: number, repositoryId: number): Promise<boolean>;
  getJobStatus?(reviewId: string): Promise<string | null>;
  findLatestJobByHeadSha?(
    installationId: number,
    repositoryId: number,
    headSha: string,
  ): Promise<{
    readonly pullNumber: number;
    readonly baseSha: string;
    readonly status?: string | undefined;
  } | null>;
  upsertInstallation(record: InstallationRecord): Promise<void>;
  recordDeliveryAndUpsertInstallation?(
    input: RecordDeliveryOnlyInput & {
      readonly installation: InstallationRecord;
      readonly initialRepositories?: readonly RepositoryInstallationRef[] | undefined;
      readonly deletedTtlEpochSeconds?: number | undefined;
    },
  ): Promise<'recorded' | 'duplicate'>;
  updateInstallationRepositories(input: UpdateInstallationRepositoriesInput): Promise<void>;
  recordDeliveryOnly(input: RecordDeliveryOnlyInput): Promise<'recorded' | 'duplicate'>;
  recordDeliveryAndEnqueueReview(
    input: EnqueueReviewInput,
  ): Promise<RecordDeliveryAndEnqueueResult>;
  cancelPendingJobsForPullRequest(input: CancelPullRequestJobsInput): Promise<number>;
  cancelPendingJobsForRepository?(input: {
    readonly installationId: number;
    readonly repositoryId: number;
    readonly reason: string;
    readonly updatedAt: string;
  }): Promise<number>;
}

export interface ReviewQueueMessage {
  readonly reviewId: string;
  readonly outboxId: string;
  readonly deliveryId: string;
  readonly correlationId: string;
  readonly installationId: number;
  readonly repositoryId: number;
  readonly repositoryFullName: string;
  readonly pullNumber: number;
  readonly headSha: string;
  readonly baseSha: string;
  readonly reviewProfileVersion: string;
  readonly enqueuedAt: string;
  readonly checkRunId?: number | undefined;
  readonly publicationVersion?: string | undefined;
}

export interface PendingOutboxItem {
  readonly outboxId: string;
  readonly createdAt: string;
  readonly attemptCount: number;
  readonly message: ReviewQueueMessage;
}

export interface OutboxRepository {
  markDispatched(outboxId: string, dispatchedAt: string, ttlEpochSeconds?: number): Promise<void>;
  incrementAttempt(outboxId: string, attemptedAt: string): Promise<void>;
  markDeadLettered?(outboxId: string, failedAt: string, reason: string): Promise<void>;
  listPendingOutboxItems(
    createdBeforeIso: string,
    limit: number,
    options?: { readonly onMalformedDeadLettered?: (() => void) | undefined },
  ): Promise<PendingOutboxItem[]>;
}

export interface ReviewQueuePublisher {
  publish(message: ReviewQueueMessage): Promise<void>;
}
