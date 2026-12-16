import { classifyWorkerFailure } from '../../domain/policies/retry-policy.js';
import { isTerminalJobState } from '../../domain/review/state-machine.js';
import type { ReviewJobState } from '../../domain/review/types.js';
import { ReviewQueueMessageSchema } from '../../schemas/webhook.schema.js';
import type { Logger } from '../../shared/logger.js';
import type { BatchResponse } from '../webhook/outbox-dispatcher.service.js';
import type { ReviewJobRepository, ReviewPipeline } from './ports.js';

export interface SqsRecord {
  readonly messageId?: string | undefined;
  readonly body?: string | undefined;
}

export interface SqsBatchEvent {
  readonly Records?: readonly SqsRecord[] | undefined;
}

export interface ReviewWorkerServiceDeps {
  readonly repository: ReviewJobRepository;
  readonly pipeline: ReviewPipeline;
  readonly logger: Logger;
  readonly publicationVersion?: string | undefined;
  readonly maxAttempts?: number | undefined;
  readonly now?: (() => Date) | undefined;
}

const DEFAULT_PUBLICATION_VERSION = 'v1';
const DEFAULT_MAX_ATTEMPTS = 5;

/**
 * Processes SQS review-job messages using optimistic DynamoDB state transitions,
 * fresh head-SHA verification, publication idempotency, and partial batch failure handling.
 */
export class ReviewWorkerService {
  private readonly repository: ReviewJobRepository;
  private readonly pipeline: ReviewPipeline;
  private readonly logger: Logger;
  private readonly publicationVersion: string;
  private readonly maxAttempts: number;
  private readonly now: () => Date;

  constructor(deps: ReviewWorkerServiceDeps) {
    this.repository = deps.repository;
    this.pipeline = deps.pipeline;
    this.logger = deps.logger;
    this.publicationVersion = deps.publicationVersion ?? DEFAULT_PUBLICATION_VERSION;
    this.maxAttempts = deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.now = deps.now ?? (() => new Date());
  }

  async processBatch(event: SqsBatchEvent): Promise<BatchResponse> {
    const records = event.Records ?? [];
    const batchItemFailures: Array<{ itemIdentifier: string }> = [];

    for (const record of records) {
      const messageId = record.messageId ?? '';
      const shouldRetry = await this.processSingleRecord(record.body);
      if (shouldRetry && messageId.length > 0) {
        batchItemFailures.push({ itemIdentifier: messageId });
      }
    }

    return { batchItemFailures };
  }

  private async processSingleRecord(rawBody: string | undefined): Promise<boolean> {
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
    const log = this.logger.child({
      correlation_id: message.correlationId,
      delivery_id: message.deliveryId,
      review_id: message.reviewId,
      installation_id: message.installationId,
      repository_id: message.repositoryId,
      pull_number: message.pullNumber,
      head_sha: message.headSha,
    });

    const job = await this.repository.getById(message.reviewId);
    if (!job) {
      log.warn('Review job record not found; acknowledging message');
      return false;
    }

    if (isTerminalJobState(job.status)) {
      log.info('Review job is already terminal; skipping', { job_status: job.status });
      return false;
    }

    const installationStatus = await this.repository.getInstallationStatus(message.installationId);
    if (installationStatus === 'suspended' || installationStatus === 'deleted') {
      if (job.status === 'QUEUED' || job.status === 'FAILED_RETRYABLE') {
        await this.repository.transition({
          reviewId: message.reviewId,
          from: job.status,
          to: 'CANCELLED',
          updatedAt: this.now().toISOString(),
          lastErrorCode: 'INSTALLATION_INACTIVE',
        });
      }
      log.info('Cancelled review job because installation is inactive', {
        installation_status: installationStatus,
      });
      return false;
    }

    const existingPublication = await this.repository.getPublication(
      message.reviewId,
      this.publicationVersion,
    );
    if (existingPublication) {
      if (job.status === 'FAILED_RETRYABLE' || job.status === 'PUBLISHING') {
        await this.repository.transition({
          reviewId: message.reviewId,
          from: job.status,
          to: existingPublication.outcome,
          updatedAt: this.now().toISOString(),
        });
      }
      log.info('Publication already recorded; skipping duplicate publish', {
        outcome: existingPublication.outcome,
      });
      return false;
    }

    if (job.status !== 'QUEUED' && job.status !== 'FAILED_RETRYABLE') {
      log.info('Review job is currently owned by another active state; skipping', {
        job_status: job.status,
      });
      return false;
    }

    const claimResult = await this.repository.transition({
      reviewId: message.reviewId,
      from: job.status,
      to: 'FETCHING_CONTEXT',
      updatedAt: this.now().toISOString(),
      incrementAttempt: true,
    });

    if (!claimResult.applied) {
      log.info('Concurrent worker claim conflict; acknowledging message');
      return false;
    }

    let currentState: ReviewJobState = claimResult.job.status;
    const attempt = claimResult.job.attemptCount;
    const totalStartMs = Date.now();
    let fetchContextMs: number;
    let analyzeMs: number;
    let validateMs: number;
    let publishMs: number;

    try {
      // 1. Pre-analysis freshness check
      const preCheck = await this.pipeline.checkPrFreshness(message);
      if (!preCheck.fresh) {
        await this.repository.transition({
          reviewId: message.reviewId,
          from: currentState,
          to: 'SUPERSEDED',
          updatedAt: this.now().toISOString(),
          lastErrorCode: 'PR_SUPERSEDED',
          supersededBySha: preCheck.currentHeadSha,
        });
        log.info('Marked review job superseded before analysis', {
          superseded_by_sha: preCheck.currentHeadSha,
        });
        return false;
      }

      // 2. Context collection
      const fetchStart = Date.now();
      const contextResult = await this.pipeline.fetchContext(message);
      fetchContextMs = Date.now() - fetchStart;

      if (contextResult.status === 'skipped') {
        await this.repository.transition({
          reviewId: message.reviewId,
          from: currentState,
          to: 'SKIPPED',
          updatedAt: this.now().toISOString(),
        });
        log.info('Review job skipped during context collection', {
          reason: contextResult.reason,
          fetch_context_ms: fetchContextMs,
        });
        return false;
      }

      // 3. Analysis
      const analyzingClaim = await this.repository.transition({
        reviewId: message.reviewId,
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

      // 5. Immediate pre-publication freshness check
      const prePublishCheck = await this.pipeline.checkPrFreshness(message);
      if (!prePublishCheck.fresh) {
        await this.repository.transition({
          reviewId: message.reviewId,
          from: currentState,
          to: 'SUPERSEDED',
          updatedAt: this.now().toISOString(),
          lastErrorCode: 'PR_SUPERSEDED',
          supersededBySha: prePublishCheck.currentHeadSha,
        });
        log.info('Marked review job superseded before publication', {
          superseded_by_sha: prePublishCheck.currentHeadSha,
        });
        return false;
      }

      // 6. Publication
      const publishingClaim = await this.repository.transition({
        reviewId: message.reviewId,
        from: currentState,
        to: 'PUBLISHING',
        updatedAt: this.now().toISOString(),
      });
      if (!publishingClaim.applied) {
        return false;
      }
      currentState = publishingClaim.job.status;

      const publishStart = Date.now();
      const pubCheck = await this.repository.getPublication(
        message.reviewId,
        this.publicationVersion,
      );
      if (pubCheck) {
        await this.repository.transition({
          reviewId: message.reviewId,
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
      });
      publishMs = Date.now() - publishStart;

      await this.repository.recordPublicationIfAbsent({
        reviewId: message.reviewId,
        publicationVersion: this.publicationVersion,
        headSha: message.headSha,
        outcome: publishResult.outcome,
        publishedAt: this.now().toISOString(),
        ...(publishResult.checkRunId !== undefined ? { checkRunId: publishResult.checkRunId } : {}),
        ...(publishResult.githubReviewId !== undefined
          ? { githubReviewId: publishResult.githubReviewId }
          : {}),
      });

      await this.repository.transition({
        reviewId: message.reviewId,
        from: currentState,
        to: publishResult.outcome,
        updatedAt: this.now().toISOString(),
      });

      const totalMs = Date.now() - totalStartMs;
      log.info('Review job finished', {
        final_state: publishResult.outcome,
        attempt,
        fetch_context_ms: fetchContextMs,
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

      log.warn('Review job failed during processing', {
        attempt,
        current_state: currentState,
        next_state: decision.nextState,
        error_code: decision.errorCode,
        should_retry: decision.shouldRetry,
        ...(decision.delaySeconds !== undefined ? { delay_seconds: decision.delaySeconds } : {}),
      });

      return decision.shouldRetry;
    }
  }
}
