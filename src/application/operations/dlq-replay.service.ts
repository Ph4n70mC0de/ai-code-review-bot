import { canOperatorReplayState } from '../../domain/review/state-machine.js';
import { ReviewQueueMessageSchema } from '../../schemas/webhook.schema.js';
import type { Logger } from '../../shared/logger.js';
import type { PrFreshnessResult } from '../review-orchestrator/ports.js';
import type { ReviewQueueMessage } from '../webhook/ports.js';
import type { DlqMessage, DlqQueueAdapter, OperatorReplayRepository } from './ports.js';

export type DlqOperationMode = 'inspect' | 'replay';

export interface DlqReplayOptions {
  readonly mode: DlqOperationMode;
  readonly maxMessages?: number | undefined;
  readonly dryRun?: boolean | undefined;
  readonly confirmed?: boolean | undefined;
  readonly replayedBy?: string | undefined;
  readonly reason?: string | undefined;
  readonly reviewIdFilter?: string | undefined;
  readonly installationIdFilter?: number | undefined;
  readonly purgeIneligible?: boolean | undefined;
}

export type DlqItemOutcome =
  | 'eligible_for_replay'
  | 'replayed'
  | 'purged_ineligible'
  | 'skipped_filtered'
  | 'skipped_malformed'
  | 'skipped_duplicate_in_batch'
  | 'skipped_installation_inactive'
  | 'skipped_repository_disabled'
  | 'skipped_pr_stale'
  | 'skipped_already_published'
  | 'skipped_job_not_found'
  | 'skipped_terminal_state'
  | 'skipped_state_conflict'
  | 'failed';

export interface DlqReplayItemReport {
  readonly messageId: string;
  readonly reviewId?: string | undefined;
  readonly installationId?: number | undefined;
  readonly headSha?: string | undefined;
  readonly jobStatus?: string | undefined;
  readonly approximateReceiveCount?: number | undefined;
  readonly outcome: DlqItemOutcome;
  readonly detail: string;
}

export interface DlqReplayReport {
  readonly mode: DlqOperationMode;
  readonly dryRun: boolean;
  readonly confirmed: boolean;
  readonly scannedCount: number;
  readonly eligibleCount: number;
  readonly replayedCount: number;
  readonly purgedCount: number;
  readonly skippedCount: number;
  readonly failedCount: number;
  readonly items: readonly DlqReplayItemReport[];
  readonly executedAt: string;
}

export interface DlqReplayServiceDeps {
  readonly queue: DlqQueueAdapter;
  readonly repository: OperatorReplayRepository;
  readonly checkPrFreshness?:
    ((message: ReviewQueueMessage) => Promise<PrFreshnessResult>) | undefined;
  readonly logger: Logger;
  readonly now?: (() => Date) | undefined;
}

const DEFAULT_MAX_MESSAGES = 10;
const MAX_BATCH_MESSAGES = 50;

function clampBatchLimit(requested?: number): number {
  if (requested === undefined) {
    return DEFAULT_MAX_MESSAGES;
  }
  if (!Number.isInteger(requested) || requested < 1 || requested > MAX_BATCH_MESSAGES) {
    throw new Error(`maxMessages must be an integer between 1 and ${String(MAX_BATCH_MESSAGES)}.`);
  }
  return requested;
}

/**
 * Provides safe DLQ inspection, dry-run planning, and idempotent operator replay.
 * Enforces explicit confirmation, audit metadata, active installation checks,
 * publication ledger checks, and state-machine validation prior to re-enqueueing.
 */
export class DlqReplayService {
  private readonly queue: DlqQueueAdapter;
  private readonly repository: OperatorReplayRepository;
  private readonly checkPrFreshness:
    ((message: ReviewQueueMessage) => Promise<PrFreshnessResult>) | undefined;
  private readonly logger: Logger;
  private readonly now: () => Date;

  constructor(deps: DlqReplayServiceDeps) {
    this.queue = deps.queue;
    this.repository = deps.repository;
    this.checkPrFreshness = deps.checkPrFreshness;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => new Date());
  }

  async execute(options: DlqReplayOptions): Promise<DlqReplayReport> {
    const mode = options.mode;
    const dryRun = mode === 'inspect' ? true : (options.dryRun ?? true);
    const confirmed = options.confirmed ?? false;
    const maxMessages = clampBatchLimit(options.maxMessages);
    const purgeIneligible = options.purgeIneligible ?? false;
    const isLiveMutation = mode === 'replay' && !dryRun;

    if (isLiveMutation) {
      if (!confirmed) {
        throw new Error(
          'Live DLQ replay requires explicit operator confirmation (confirmed=true / --confirm).',
        );
      }
      if (!options.replayedBy || options.replayedBy.trim().length === 0) {
        throw new Error('Live DLQ replay requires non-empty replayedBy operator identifier.');
      }
      if (!options.reason || options.reason.trim().length === 0) {
        throw new Error('Live DLQ replay requires a non-empty audit reason.');
      }
    }

    const messages = await this.queue.receiveBatch(maxMessages);
    const seenReviewIds = new Set<string>();
    const items: DlqReplayItemReport[] = [];

    for (const msg of messages) {
      try {
        const result = await this.processMessage(msg, {
          isLiveMutation,
          purgeIneligible,
          replayedBy: options.replayedBy?.trim() ?? '',
          reason: options.reason?.trim() ?? '',
          ...(options.reviewIdFilter !== undefined
            ? { reviewIdFilter: options.reviewIdFilter }
            : {}),
          ...(options.installationIdFilter !== undefined
            ? { installationIdFilter: options.installationIdFilter }
            : {}),
          seenReviewIds,
        });
        items.push(result);
      } catch (error) {
        try {
          await this.queue.releaseVisibility(msg.receiptHandle);
        } catch {
          // Best-effort release so remaining messages in the batch proceed.
        }
        items.push({
          messageId: msg.messageId,
          ...(msg.approximateReceiveCount !== undefined
            ? { approximateReceiveCount: msg.approximateReceiveCount }
            : {}),
          outcome: 'failed',
          detail:
            error instanceof Error
              ? `Unexpected error inspecting/replaying message: ${error.message}`
              : 'Unexpected error inspecting/replaying message.',
        });
      }
    }

    const eligibleCount = items.filter(
      (item) => item.outcome === 'eligible_for_replay' || item.outcome === 'replayed',
    ).length;
    const replayedCount = items.filter((item) => item.outcome === 'replayed').length;
    const purgedCount = items.filter((item) => item.outcome === 'purged_ineligible').length;
    const failedCount = items.filter((item) => item.outcome === 'failed').length;
    const skippedCount = items.filter(
      (item) => item.outcome.startsWith('skipped_') || item.outcome === 'purged_ineligible',
    ).length;

    const executedAt = this.now().toISOString();
    this.logger.info('Completed DLQ replay run', {
      mode,
      dry_run: dryRun,
      scanned_count: items.length,
      eligible_count: eligibleCount,
      replayed_count: replayedCount,
      purged_count: purgedCount,
      skipped_count: skippedCount,
      failed_count: failedCount,
    });

    return {
      mode,
      dryRun,
      confirmed,
      scannedCount: items.length,
      eligibleCount,
      replayedCount,
      purgedCount,
      skippedCount,
      failedCount,
      items,
      executedAt,
    };
  }

  private async releaseOrPurgeIneligible(
    msg: DlqMessage,
    baseReport: Omit<DlqReplayItemReport, 'outcome' | 'detail'>,
    skippedOutcome: DlqItemOutcome,
    detail: string,
    canPurge: boolean,
  ): Promise<DlqReplayItemReport> {
    if (canPurge) {
      await this.queue.deleteFromDlq(msg.receiptHandle);
      return {
        ...baseReport,
        outcome: 'purged_ineligible',
        detail: `${detail} (purged from DLQ per operator option)`,
      };
    }

    await this.queue.releaseVisibility(msg.receiptHandle);
    return {
      ...baseReport,
      outcome: skippedOutcome,
      detail,
    };
  }

  private async processMessage(
    msg: DlqMessage,
    ctx: {
      isLiveMutation: boolean;
      purgeIneligible: boolean;
      replayedBy: string;
      reason: string;
      reviewIdFilter?: string;
      installationIdFilter?: number;
      seenReviewIds: Set<string>;
    },
  ): Promise<DlqReplayItemReport> {
    const canPurge = ctx.isLiveMutation && ctx.purgeIneligible;

    let rawJson: unknown;
    try {
      rawJson = JSON.parse(msg.body);
    } catch {
      return this.releaseOrPurgeIneligible(
        msg,
        {
          messageId: msg.messageId,
          ...(msg.approximateReceiveCount !== undefined
            ? { approximateReceiveCount: msg.approximateReceiveCount }
            : {}),
        },
        'skipped_malformed',
        'DLQ body is not valid JSON.',
        canPurge,
      );
    }

    const parsed = ReviewQueueMessageSchema.safeParse(rawJson);
    if (!parsed.success) {
      return this.releaseOrPurgeIneligible(
        msg,
        {
          messageId: msg.messageId,
          ...(msg.approximateReceiveCount !== undefined
            ? { approximateReceiveCount: msg.approximateReceiveCount }
            : {}),
        },
        'skipped_malformed',
        'DLQ payload does not match ReviewQueueMessageSchema.',
        canPurge,
      );
    }

    const queueMessage = parsed.data;
    const baseReport: Omit<DlqReplayItemReport, 'outcome' | 'detail'> = {
      messageId: msg.messageId,
      reviewId: queueMessage.reviewId,
      installationId: queueMessage.installationId,
      headSha: queueMessage.headSha,
      ...(msg.approximateReceiveCount !== undefined
        ? { approximateReceiveCount: msg.approximateReceiveCount }
        : {}),
    };

    if (
      (ctx.reviewIdFilter !== undefined && queueMessage.reviewId !== ctx.reviewIdFilter) ||
      (ctx.installationIdFilter !== undefined &&
        queueMessage.installationId !== ctx.installationIdFilter)
    ) {
      await this.queue.releaseVisibility(msg.receiptHandle);
      return {
        ...baseReport,
        outcome: 'skipped_filtered',
        detail: 'Message does not match operator filter criteria.',
      };
    }

    if (ctx.seenReviewIds.has(queueMessage.reviewId)) {
      return this.releaseOrPurgeIneligible(
        msg,
        baseReport,
        'skipped_duplicate_in_batch',
        'Duplicate reviewId already encountered in this replay batch.',
        canPurge,
      );
    }
    ctx.seenReviewIds.add(queueMessage.reviewId);

    const installationStatus = await this.repository.getInstallationStatus(
      queueMessage.installationId,
    );
    if (installationStatus === 'suspended' || installationStatus === 'deleted') {
      return this.releaseOrPurgeIneligible(
        msg,
        baseReport,
        'skipped_installation_inactive',
        `Installation ${String(queueMessage.installationId)} is ${installationStatus}.`,
        canPurge,
      );
    }

    if (this.repository.isRepositoryEnabled) {
      const repoEnabled = await this.repository.isRepositoryEnabled(
        queueMessage.installationId,
        queueMessage.repositoryId,
      );
      if (!repoEnabled) {
        return this.releaseOrPurgeIneligible(
          msg,
          baseReport,
          'skipped_repository_disabled',
          `Repository ${String(queueMessage.repositoryId)} is disabled or removed.`,
          canPurge,
        );
      }
    }

    if (this.repository.isRepositoryConfigEnabled) {
      const configEnabled = await this.repository.isRepositoryConfigEnabled(
        queueMessage.installationId,
        queueMessage.repositoryId,
      );
      if (!configEnabled) {
        return this.releaseOrPurgeIneligible(
          msg,
          baseReport,
          'skipped_repository_disabled',
          `Repository ${String(queueMessage.repositoryId)} opted out via RepositoryConfig.`,
          canPurge,
        );
      }
    }

    const job = await this.repository.getById(queueMessage.reviewId);
    if (!job) {
      return this.releaseOrPurgeIneligible(
        msg,
        baseReport,
        'skipped_job_not_found',
        `No ReviewJob record found for ${queueMessage.reviewId}.`,
        canPurge,
      );
    }

    if (
      job.installationId !== queueMessage.installationId ||
      job.repositoryId !== queueMessage.repositoryId ||
      job.pullNumber !== queueMessage.pullNumber ||
      job.headSha !== queueMessage.headSha
    ) {
      return this.releaseOrPurgeIneligible(
        msg,
        { ...baseReport, jobStatus: job.status },
        'skipped_malformed',
        'DLQ message tenant/job metadata does not match persisted ReviewJob record.',
        canPurge,
      );
    }

    const reportWithJob = { ...baseReport, jobStatus: job.status };
    if (!canOperatorReplayState(job.status)) {
      return this.releaseOrPurgeIneligible(
        msg,
        reportWithJob,
        'skipped_terminal_state',
        `Job status ${job.status} is not eligible for operator replay.`,
        canPurge,
      );
    }

    const effectivePubVersion = queueMessage.publicationVersion ?? 'v1';
    const existingPublication = await this.repository.getPublication(
      queueMessage.reviewId,
      effectivePubVersion,
    );
    let replayPublicationVersion: string | undefined;
    if (existingPublication) {
      // Allow operator replay of PARTIAL jobs (including retry after a prior failed sendToMainQueue).
      if (
        existingPublication.outcome === 'PARTIAL' &&
        (job.status === 'PARTIAL' || job.status === 'QUEUED')
      ) {
        const stableId = msg.messageId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 12) || 'dlq';
        replayPublicationVersion = `${effectivePubVersion}-replay-${stableId}`;
      } else {
        return this.releaseOrPurgeIneligible(
          msg,
          reportWithJob,
          'skipped_already_published',
          `Publication ${effectivePubVersion} already exists for ${queueMessage.reviewId}.`,
          canPurge,
        );
      }
    }

    if (this.checkPrFreshness) {
      const freshness = await this.checkPrFreshness(queueMessage);
      if (!freshness.fresh) {
        return this.releaseOrPurgeIneligible(
          msg,
          reportWithJob,
          'skipped_pr_stale',
          `PR head is stale or closed (current=${freshness.currentHeadSha}, reason=${freshness.reason ?? 'sha_changed'}).`,
          canPurge,
        );
      }
    }

    if (!ctx.isLiveMutation) {
      await this.queue.releaseVisibility(msg.receiptHandle);
      return {
        ...reportWithJob,
        outcome: 'eligible_for_replay',
        detail: `Eligible for replay from status ${job.status}.`,
      };
    }

    const replayedAt = this.now().toISOString();
    const resetResult = await this.repository.resetForOperatorReplay({
      reviewId: queueMessage.reviewId,
      installationId: queueMessage.installationId,
      replayedBy: ctx.replayedBy,
      reason: ctx.reason,
      replayedAt,
    });

    if (!resetResult.applied) {
      await this.queue.releaseVisibility(msg.receiptHandle);
      return {
        ...reportWithJob,
        outcome: 'skipped_state_conflict',
        detail: 'Job state changed concurrently before operator replay could transition to QUEUED.',
      };
    }

    const replayMessage: ReviewQueueMessage =
      replayPublicationVersion !== undefined
        ? { ...queueMessage, publicationVersion: replayPublicationVersion }
        : queueMessage;

    try {
      await this.queue.sendToMainQueue(replayMessage);
    } catch (error) {
      await this.queue.releaseVisibility(msg.receiptHandle);
      return {
        ...reportWithJob,
        outcome: 'failed',
        detail:
          error instanceof Error
            ? `Failed to enqueue message onto ReviewQueue (retained in DLQ): ${error.message}`
            : 'Failed to enqueue message onto ReviewQueue (retained in DLQ).',
      };
    }

    try {
      await this.queue.deleteFromDlq(msg.receiptHandle);
    } catch (error) {
      this.logger.warn('Replayed message sent to ReviewQueue but failed to delete from DLQ', {
        review_id: queueMessage.reviewId,
        message_id: msg.messageId,
        error,
      });
    }

    return {
      ...reportWithJob,
      jobStatus: 'QUEUED',
      outcome: 'replayed',
      detail: 'Reset job to QUEUED, sent to ReviewQueue, and deleted from DLQ.',
    };
  }
}
