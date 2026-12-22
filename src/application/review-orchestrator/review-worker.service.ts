import type { UniquePrTracker } from '../../adapters/persistence/dynamodb-operational-store.js';
import type { QueueVisibilityAdapter } from '../../adapters/queue/sqs-visibility.adapter.js';
import type { FairnessDecision } from '../../domain/policies/operational-controls.js';
import { classifyWorkerFailure } from '../../domain/policies/retry-policy.js';
import { ACTIVE_PROCESSING_STATES, isTerminalJobState } from '../../domain/review/state-machine.js';
import type { ReviewJobState } from '../../domain/review/types.js';
import { ReviewQueueMessageSchema } from '../../schemas/webhook.schema.js';
import { ERROR_RETRY_CLASS, type ErrorCode } from '../../shared/errors.js';
import type { Logger } from '../../shared/logger.js';
import type { MetricsEmitter } from '../../shared/metrics.js';
import type { BatchResponse } from '../webhook/outbox-dispatcher.service.js';
import type { ReviewJobRepository, ReviewPipeline } from './ports.js';

export interface SqsRecord {
  readonly messageId?: string | undefined;
  readonly body?: string | undefined;
  readonly receiptHandle?: string | undefined;
}

export interface SqsBatchEvent {
  readonly Records?: readonly SqsRecord[] | undefined;
}

export interface FairnessLimiterPort {
  checkAndRecord(
    installationId: number,
    nowMs?: number,
  ): FairnessDecision | Promise<FairnessDecision>;
}

export interface ReviewWorkerServiceDeps {
  readonly repository: ReviewJobRepository;
  readonly pipeline: ReviewPipeline;
  readonly logger: Logger;
  readonly publicationVersion?: string | undefined;
  readonly maxAttempts?: number | undefined;
  readonly staleLeaseMs?: number | undefined;
  readonly visibilityAdapter?: QueueVisibilityAdapter | undefined;
  readonly fairnessLimiter?: FairnessLimiterPort | undefined;
  readonly uniquePrTracker?: UniquePrTracker | undefined;
  readonly metrics?: MetricsEmitter | undefined;
  readonly now?: (() => Date) | undefined;
}

const DEFAULT_PUBLICATION_VERSION = 'v1';
const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_STALE_LEASE_MS = 180_000;

/**
 * Processes SQS review-job messages using optimistic DynamoDB state transitions,
 * stale-lease reclamation, fresh head-SHA verification, publication idempotency,
 * per-installation fairness, SQS visibility backoff, and partial batch failure handling.
 */
export class ReviewWorkerService {
  private readonly repository: ReviewJobRepository;
  private readonly pipeline: ReviewPipeline;
  private readonly logger: Logger;
  private readonly publicationVersion: string;
  private readonly maxAttempts: number;
  private readonly staleLeaseMs: number;
  private readonly visibilityAdapter: QueueVisibilityAdapter | undefined;
  private readonly fairnessLimiter: FairnessLimiterPort | undefined;
  private readonly uniquePrTracker: UniquePrTracker | undefined;
  private readonly metrics: MetricsEmitter | undefined;
  private readonly now: () => Date;

  constructor(deps: ReviewWorkerServiceDeps) {
    this.repository = deps.repository;
    this.pipeline = deps.pipeline;
    this.logger = deps.logger;
    this.publicationVersion = deps.publicationVersion ?? DEFAULT_PUBLICATION_VERSION;
    this.maxAttempts = deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.staleLeaseMs = deps.staleLeaseMs ?? DEFAULT_STALE_LEASE_MS;
    this.visibilityAdapter = deps.visibilityAdapter;
    this.fairnessLimiter = deps.fairnessLimiter;
    this.uniquePrTracker = deps.uniquePrTracker;
    this.metrics = deps.metrics;
    this.now = deps.now ?? (() => new Date());
  }

  async processBatch(event: SqsBatchEvent): Promise<BatchResponse> {
    const records = event.Records ?? [];
    const batchItemFailures: Array<{ itemIdentifier: string }> = [];

    for (const record of records) {
      const messageId = record.messageId ?? '';
      try {
        const shouldRetry = await this.processSingleRecord(record);
        if (shouldRetry && messageId.length > 0) {
          batchItemFailures.push({ itemIdentifier: messageId });
        }
      } catch (error) {
        this.logger.error('Unhandled error processing SQS record; isolating failure to item', {
          message_id: messageId,
          error,
        });
        if (messageId.length > 0) {
          batchItemFailures.push({ itemIdentifier: messageId });
        }
      }
    }

    return { batchItemFailures };
  }

  private async applyVisibilityDelay(
    receiptHandle: string | undefined,
    delaySeconds: number,
    log: Logger,
  ): Promise<void> {
    if (!receiptHandle || !this.visibilityAdapter) {
      return;
    }

    try {
      await this.visibilityAdapter.changeMessageVisibility(receiptHandle, delaySeconds);
    } catch (error) {
      log.warn('Failed to update SQS message visibility timeout', {
        delay_seconds: delaySeconds,
        error,
      });
    }
  }

  private async isTargetActive(
    installationId: number,
    repositoryId: number,
  ): Promise<string | null> {
    const installationStatus = await this.repository.getInstallationStatus(installationId);
    if (installationStatus === 'suspended' || installationStatus === 'deleted') {
      return `installation_${installationStatus}`;
    }

    if (this.repository.isRepositoryEnabled) {
      const repoEnabled = await this.repository.isRepositoryEnabled(installationId, repositoryId);
      if (!repoEnabled) {
        return 'repository_disabled';
      }
    }

    return null;
  }

  private async processSingleRecord(record: SqsRecord): Promise<boolean> {
    const rawBody = record.body;
    if (!rawBody) {
      this.logger.error('Ignoring SQS record with empty body');
      return false;
    }

    let jsonBody: unknown;
    try {
      jsonBody = JSON.parse(rawBody);
    } catch {
      this.logger.error('Ignoring SQS record with invalid JSON body');
      return false;
    }

    const parsedMessage = ReviewQueueMessageSchema.safeParse(jsonBody);
    if (!parsedMessage.success) {
      this.logger.error('Ignoring SQS record failing ReviewQueueMessageSchema validation');
      return false;
    }

    const message = parsedMessage.data;
    const effectivePubVersion = message.publicationVersion ?? this.publicationVersion;
    const log = this.logger.child({
      correlation_id: message.correlationId,
      delivery_id: message.deliveryId,
      review_id: message.reviewId,
      installation_id: message.installationId,
      repository_id: message.repositoryId,
      pull_number: message.pullNumber,
      head_sha: message.headSha,
      review_profile_version: message.reviewProfileVersion,
    });

    const job = await this.repository.getById(message.reviewId);
    if (!job) {
      log.warn('Review job record not found; acknowledging message');
      return false;
    }

    // Tenant consistency check between queue message and persisted job record.
    if (
      job.installationId !== message.installationId ||
      job.repositoryId !== message.repositoryId ||
      job.pullNumber !== message.pullNumber ||
      job.headSha !== message.headSha
    ) {
      log.error('Tenant/job metadata mismatch between SQS message and ReviewJob; rejecting', {
        job_installation_id: job.installationId,
        job_repository_id: job.repositoryId,
        job_pull_number: job.pullNumber,
      });
      return false;
    }

    if (isTerminalJobState(job.status)) {
      // If a retryable failure hit maxAttempts before SQS redrive, keep signaling failure (0s delay)
      // so SQS finishes moving the message into the DLQ instead of silently deleting it.
      if (job.status === 'FAILED_PERMANENT' && job.attemptCount >= this.maxAttempts) {
        const lastCode = job.lastErrorCode;
        const retryClass =
          lastCode !== undefined && lastCode in ERROR_RETRY_CLASS
            ? ERROR_RETRY_CLASS[lastCode as ErrorCode]
            : undefined;
        if (
          lastCode === 'TRANSIENT_INFRA_ERROR' ||
          retryClass === 'retryable' ||
          retryClass === 'delayed_retry'
        ) {
          await this.applyVisibilityDelay(record.receiptHandle, 0, log);
          return true;
        }
      }
      log.info('Review job is already terminal; skipping', { job_status: job.status });
      return false;
    }

    const inactiveReason = await this.isTargetActive(message.installationId, message.repositoryId);
    if (inactiveReason !== null) {
      if (!isTerminalJobState(job.status)) {
        await this.repository.transition({
          reviewId: message.reviewId,
          installationId: message.installationId,
          from: job.status,
          to: 'CANCELLED',
          updatedAt: this.now().toISOString(),
          lastErrorCode: 'INSTALLATION_INACTIVE',
        });
      }
      this.metrics?.increment('ReviewJobCancelled', 1, { reason: inactiveReason });
      log.info('Cancelled review job because installation/repository is inactive', {
        reason: inactiveReason,
      });
      return false;
    }

    const existingPublication = await this.repository.getPublication(
      message.reviewId,
      effectivePubVersion,
    );
    if (existingPublication) {
      if (!isTerminalJobState(job.status)) {
        await this.repository.transition({
          reviewId: message.reviewId,
          installationId: message.installationId,
          from: job.status,
          to: existingPublication.outcome,
          updatedAt: this.now().toISOString(),
        });
      }
      log.info('Publication already recorded; skipping duplicate publish', {
        outcome: existingPublication.outcome,
        publication_version: effectivePubVersion,
      });
      return false;
    }

    // Confirm job is claimable BEFORE consuming installation fairness quota so duplicates don't burn budget.
    const isStandardClaim = job.status === 'QUEUED' || job.status === 'FAILED_RETRYABLE';
    const isStaleReclaim =
      ACTIVE_PROCESSING_STATES.has(job.status) &&
      this.repository.reclaimStaleJob !== undefined &&
      job.attemptCount < this.maxAttempts &&
      (() => {
        const updatedMs = Date.parse(job.updatedAt);
        const staleBeforeMs = this.now().getTime() - this.staleLeaseMs;
        return Number.isFinite(updatedMs) && updatedMs <= staleBeforeMs;
      })();

    if (!isStandardClaim && !isStaleReclaim) {
      log.info('Review job is currently owned by another active state or exhausted; skipping', {
        job_status: job.status,
        attempt_count: job.attemptCount,
      });
      return false;
    }

    if (this.fairnessLimiter) {
      const fairness = await this.fairnessLimiter.checkAndRecord(
        message.installationId,
        this.now().getTime(),
      );
      if (!fairness.allowed) {
        log.warn('Installation fairness limit reached; deferring review job', {
          retry_after_seconds: fairness.retryAfterSeconds,
        });
        await this.applyVisibilityDelay(record.receiptHandle, fairness.retryAfterSeconds, log);
        return true;
      }
    }

    let claimResult;
    if (isStandardClaim) {
      claimResult = await this.repository.transition({
        reviewId: message.reviewId,
        installationId: message.installationId,
        from: job.status,
        to: 'FETCHING_CONTEXT',
        updatedAt: this.now().toISOString(),
        incrementAttempt: true,
      });
    } else {
      if (!this.repository.reclaimStaleJob) {
        log.info('Stale job reclaim unavailable; acknowledging message');
        return false;
      }
      const staleBeforeMs = this.now().getTime() - this.staleLeaseMs;
      claimResult = await this.repository.reclaimStaleJob({
        reviewId: message.reviewId,
        installationId: message.installationId,
        from: job.status,
        staleBeforeIso: new Date(staleBeforeMs).toISOString(),
        updatedAt: this.now().toISOString(),
      });
      if (claimResult.applied) {
        log.warn('Reclaimed stale active review job after worker lease expired', {
          previous_state: job.status,
          previous_updated_at: job.updatedAt,
        });
      }
    }

    if (!claimResult.applied) {
      log.info('Concurrent worker claim conflict; acknowledging message');
      return false;
    }

    let currentState: ReviewJobState = claimResult.job.status;
    let knownCheckRunId: number | undefined = claimResult.job.checkRunId ?? message.checkRunId;
    const attempt = claimResult.job.attemptCount;
    const totalStartMs = Date.now();
    let fetchContextMs: number;
    let analyzeMs: number;
    let validateMs: number;
    let publishMs: number;

    const recordCheckRunIdSafely = async (checkRunId: number): Promise<void> => {
      if (checkRunId <= 0) {
        return;
      }
      knownCheckRunId = checkRunId;
      if (this.repository.recordCheckRunId) {
        try {
          await this.repository.recordCheckRunId(
            message.reviewId,
            checkRunId,
            this.now().toISOString(),
          );
        } catch (recordErr) {
          log.warn('Failed to persist checkRunId mid-publication; continuing', {
            check_run_id: checkRunId,
            error: recordErr,
          });
        }
      }
    };

    try {
      // 1. Pre-analysis freshness check
      const preCheck = await this.pipeline.checkPrFreshness(message);
      if (!preCheck.fresh) {
        const isClosed = preCheck.reason === 'closed';
        const terminalState = isClosed ? 'CANCELLED' : 'SUPERSEDED';
        await this.repository.transition({
          reviewId: message.reviewId,
          installationId: message.installationId,
          from: currentState,
          to: terminalState,
          updatedAt: this.now().toISOString(),
          lastErrorCode: isClosed ? 'PR_CONTEXT_UNAVAILABLE' : 'PR_SUPERSEDED',
          ...(isClosed ? {} : { supersededBySha: preCheck.currentHeadSha }),
        });
        this.metrics?.increment(isClosed ? 'ReviewJobCancelled' : 'ReviewJobSuperseded');
        log.info(
          isClosed
            ? 'Cancelled review job because pull request is closed'
            : 'Marked review job superseded before analysis',
          { superseded_by_sha: preCheck.currentHeadSha },
        );
        return false;
      }

      // Optional best-effort in_progress Check Run signal
      if (this.pipeline.publishInProgressCheckRun) {
        try {
          const started = await this.pipeline.publishInProgressCheckRun({
            message,
            ...(knownCheckRunId !== undefined ? { existingCheckRunId: knownCheckRunId } : {}),
          });
          await recordCheckRunIdSafely(started.checkRunId);
        } catch (checkRunErr) {
          log.warn('Failed to publish in_progress Check Run; continuing review', {
            error: checkRunErr,
          });
        }
      }

      // 2. Context collection
      const fetchStart = Date.now();
      const contextResult = await this.pipeline.fetchContext(message);
      fetchContextMs = Date.now() - fetchStart;

      if (contextResult.status === 'skipped') {
        if (contextResult.reason === 'repository_disabled_by_config') {
          await this.repository.transition({
            reviewId: message.reviewId,
            installationId: message.installationId,
            from: currentState,
            to: 'CANCELLED',
            updatedAt: this.now().toISOString(),
            lastErrorCode: 'INSTALLATION_INACTIVE',
          });
          this.metrics?.increment('ReviewJobCancelled', 1, { reason: contextResult.reason });
          log.info('Cancelled review job because repository opted out via config', {
            reason: contextResult.reason,
            fetch_context_ms: fetchContextMs,
          });
          return false;
        }
        if (this.pipeline.publishSkippedCheckRun) {
          try {
            const skippedCheck = await this.pipeline.publishSkippedCheckRun({
              message,
              reason: contextResult.reason,
              ...(knownCheckRunId !== undefined ? { existingCheckRunId: knownCheckRunId } : {}),
            });
            await recordCheckRunIdSafely(skippedCheck.checkRunId);
          } catch (checkRunErr) {
            log.warn('Failed to publish skipped Check Run', { error: checkRunErr });
          }
        }
        await this.repository.transition({
          reviewId: message.reviewId,
          installationId: message.installationId,
          from: currentState,
          to: 'SKIPPED',
          updatedAt: this.now().toISOString(),
        });
        this.metrics?.increment('ReviewJobSkipped', 1, { reason: contextResult.reason });
        log.info('Review job skipped during context collection', {
          reason: contextResult.reason,
          fetch_context_ms: fetchContextMs,
        });
        return false;
      }

      // 3. Analysis
      const analyzingClaim = await this.repository.transition({
        reviewId: message.reviewId,
        installationId: message.installationId,
        from: currentState,
        to: 'ANALYZING',
        updatedAt: this.now().toISOString(),
      });
      if (!analyzingClaim.applied) {
        return false;
      }
      currentState = analyzingClaim.job.status;

      const analyzeStart = Date.now();
      const analysisResult = await this.pipeline.analyze({
        message,
        context: contextResult.context,
      });
      analyzeMs = Date.now() - analyzeStart;

      // 4. Validation
      const validatingClaim = await this.repository.transition({
        reviewId: message.reviewId,
        installationId: message.installationId,
        from: currentState,
        to: 'VALIDATING',
        updatedAt: this.now().toISOString(),
      });
      if (!validatingClaim.applied) {
        return false;
      }
      currentState = validatingClaim.job.status;

      const validateStart = Date.now();
      const validationResult = await this.pipeline.validate({
        message,
        analysis: analysisResult.analysis,
      });
      validateMs = Date.now() - validateStart;

      // 5. Immediate pre-publication installation/repo + freshness checks
      const prePublishInactive = await this.isTargetActive(
        message.installationId,
        message.repositoryId,
      );
      if (prePublishInactive !== null) {
        await this.repository.transition({
          reviewId: message.reviewId,
          installationId: message.installationId,
          from: currentState,
          to: 'CANCELLED',
          updatedAt: this.now().toISOString(),
          lastErrorCode: 'INSTALLATION_INACTIVE',
        });
        this.metrics?.increment('ReviewJobCancelled', 1, { reason: prePublishInactive });
        log.info('Cancelled review job before publication because target is inactive', {
          reason: prePublishInactive,
        });
        return false;
      }

      const prePublishCheck = await this.pipeline.checkPrFreshness(message);
      if (!prePublishCheck.fresh) {
        const isClosed = prePublishCheck.reason === 'closed';
        await this.repository.transition({
          reviewId: message.reviewId,
          installationId: message.installationId,
          from: currentState,
          to: isClosed ? 'CANCELLED' : 'SUPERSEDED',
          updatedAt: this.now().toISOString(),
          lastErrorCode: isClosed ? 'PR_CONTEXT_UNAVAILABLE' : 'PR_SUPERSEDED',
          ...(isClosed ? {} : { supersededBySha: prePublishCheck.currentHeadSha }),
        });
        this.metrics?.increment(isClosed ? 'ReviewJobCancelled' : 'ReviewJobSuperseded');
        log.info(
          isClosed
            ? 'Cancelled review job before publication because pull request is closed'
            : 'Marked review job superseded before publication',
          { superseded_by_sha: prePublishCheck.currentHeadSha },
        );
        return false;
      }

      // 6. Publication
      const publishingClaim = await this.repository.transition({
        reviewId: message.reviewId,
        installationId: message.installationId,
        from: currentState,
        to: 'PUBLISHING',
        updatedAt: this.now().toISOString(),
      });
      if (!publishingClaim.applied) {
        return false;
      }
      currentState = publishingClaim.job.status;

      const publishStart = Date.now();
      const pubCheck = await this.repository.getPublication(message.reviewId, effectivePubVersion);
      if (pubCheck) {
        await this.repository.transition({
          reviewId: message.reviewId,
          installationId: message.installationId,
          from: currentState,
          to: pubCheck.outcome,
          updatedAt: this.now().toISOString(),
        });
        return false;
      }

      const publishResult = await this.pipeline.publish({
        message,
        validatedResult: validationResult.validatedResult,
        outcome: validationResult.outcome,
        ...(knownCheckRunId !== undefined ? { existingCheckRunId: knownCheckRunId } : {}),
        onCheckRunCreated: recordCheckRunIdSafely,
      });
      publishMs = Date.now() - publishStart;

      await this.repository.recordPublicationIfAbsent({
        reviewId: message.reviewId,
        publicationVersion: effectivePubVersion,
        headSha: message.headSha,
        outcome: publishResult.outcome,
        publishedAt: this.now().toISOString(),
        ...(publishResult.checkRunId !== undefined
          ? { checkRunId: publishResult.checkRunId }
          : knownCheckRunId !== undefined
            ? { checkRunId: knownCheckRunId }
            : {}),
        ...(publishResult.githubReviewId !== undefined
          ? { githubReviewId: publishResult.githubReviewId }
          : {}),
      });

      await this.repository.transition({
        reviewId: message.reviewId,
        installationId: message.installationId,
        from: currentState,
        to: publishResult.outcome,
        updatedAt: this.now().toISOString(),
      });

      const totalMs = Date.now() - totalStartMs;
      const metricName =
        publishResult.outcome === 'PARTIAL' ? 'ReviewJobPartial' : 'ReviewJobCompleted';
      const completionMetrics: Array<{
        name: string;
        value: number;
        unit: 'Count' | 'Milliseconds';
      }> = [
        { name: metricName, value: 1, unit: 'Count' },
        { name: 'RevisionJobCompleted', value: 1, unit: 'Count' },
        { name: 'ReviewDurationMs', value: totalMs, unit: 'Milliseconds' },
      ];

      if (this.uniquePrTracker) {
        try {
          const isNewUnique = await this.uniquePrTracker.recordUniquePrReviewedIfAbsent({
            installationId: message.installationId,
            repositoryId: message.repositoryId,
            pullNumber: message.pullNumber,
            recordedAtMs: this.now().getTime(),
          });
          if (isNewUnique) {
            completionMetrics.push({ name: 'UniquePrReviewed', value: 1, unit: 'Count' });
          }
        } catch (uniqueErr) {
          log.warn('Failed to record UniquePrReviewed metric', { error: uniqueErr });
        }
      }

      this.metrics?.emit(completionMetrics, { outcome: publishResult.outcome });

      log.info('Review job finished', {
        final_state: publishResult.outcome,
        attempt,
        ...(analysisResult.promptVersion !== undefined
          ? { prompt_version: analysisResult.promptVersion }
          : {}),
        fetch_context_ms: fetchContextMs,
        ...(analysisResult.scannerDurationMs !== undefined
          ? { scanner_ms: analysisResult.scannerDurationMs }
          : {}),
        ...(analysisResult.aiDurationMs !== undefined
          ? { ai_ms: analysisResult.aiDurationMs }
          : {}),
        analyze_ms: analyzeMs,
        validate_ms: validateMs,
        publish_ms: publishMs,
        total_ms: totalMs,
      });

      return false;
    } catch (error) {
      const decision = classifyWorkerFailure(error, {
        attempt,
        maxAttempts: this.maxAttempts,
      });

      try {
        await this.repository.transition({
          reviewId: message.reviewId,
          installationId: message.installationId,
          from: currentState,
          to: decision.nextState,
          updatedAt: this.now().toISOString(),
          lastErrorCode: decision.errorCode,
        });
      } catch (transitionError) {
        log.error('Failed to persist failure state transition', {
          current_state: currentState,
          target_state: decision.nextState,
          error: transitionError,
        });
      }

      if (decision.shouldRetry && decision.delaySeconds !== undefined) {
        await this.applyVisibilityDelay(record.receiptHandle, decision.delaySeconds, log);
      } else if (decision.routeToDlq === true) {
        await this.applyVisibilityDelay(record.receiptHandle, 0, log);
      }

      if (decision.errorCode === 'GITHUB_RATE_LIMITED') {
        this.metrics?.increment('GitHubRateLimited');
      } else if (decision.errorCode === 'AI_PROVIDER_RATE_LIMITED') {
        this.metrics?.increment('AiProviderRateLimited');
      } else if (
        decision.errorCode === 'AI_PROVIDER_UNAVAILABLE' ||
        decision.errorCode === 'AI_OUTPUT_INVALID'
      ) {
        this.metrics?.increment('AiProviderError');
      }

      if (decision.nextState === 'FAILED_PERMANENT') {
        this.metrics?.increment('ReviewJobFailedPermanent', 1, {
          error_code: decision.errorCode,
        });
      }

      log.warn('Review job failed during processing', {
        attempt,
        current_state: currentState,
        next_state: decision.nextState,
        error_code: decision.errorCode,
        should_retry: decision.shouldRetry,
        route_to_dlq: decision.routeToDlq ?? false,
        ...(decision.delaySeconds !== undefined ? { delay_seconds: decision.delaySeconds } : {}),
      });

      return decision.shouldRetry || decision.routeToDlq === true;
    }
  }
}
