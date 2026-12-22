import type { InstallationStatus } from '../../domain/installation/types.js';
import { buildOutboxKey, buildReviewIdentity } from '../../domain/review/idempotency.js';
import {
  CheckRunWebhookSchema,
  InstallationRepositoriesWebhookSchema,
  InstallationWebhookSchema,
  PullRequestWebhookSchema,
  parseWebhookHeaders,
} from '../../schemas/webhook.schema.js';
import { AppError } from '../../shared/errors.js';
import { createCorrelationId, type Logger } from '../../shared/logger.js';
import type { MetricsEmitter } from '../../shared/metrics.js';
import type { WebhookIngestionRepository, WebhookSecretProvider } from './ports.js';
import { decodeRawWebhookBody, verifyGitHubWebhookSignature } from './signature.js';

const REVIEWABLE_PR_ACTIONS = new Set(['opened', 'reopened', 'synchronize', 'ready_for_review']);
const DELIVERY_TTL_SECONDS = 7 * 24 * 60 * 60;
const DELETED_INSTALLATION_TTL_SECONDS = 30 * 24 * 60 * 60;

export interface WebhookIngestionRequest {
  readonly headers: Readonly<Record<string, string | undefined>> | undefined;
  readonly body: string | undefined;
  readonly isBase64Encoded?: boolean | undefined;
}

export interface WebhookIngestionResponse {
  readonly statusCode: 200 | 202;
  readonly outcome: 'pong' | 'accepted' | 'duplicate' | 'ignored' | 'cancelled';
  readonly correlationId: string;
  readonly deliveryId: string;
  readonly reviewId?: string | undefined;
  readonly reason?: string | undefined;
}

export interface WebhookIngestionServiceDeps {
  readonly secretProvider: WebhookSecretProvider;
  readonly repository: WebhookIngestionRepository;
  readonly reviewProfileVersion: string;
  readonly logger: Logger;
  readonly metrics?: MetricsEmitter | undefined;
  readonly now?: (() => Date) | undefined;
  readonly correlationIdFactory?: (() => string) | undefined;
}

/**
 * Authenticates, validates, deduplicates, and atomically enqueues GitHub webhook deliveries.
 */
export class WebhookIngestionService {
  private readonly secretProvider: WebhookSecretProvider;
  private readonly repository: WebhookIngestionRepository;
  private readonly reviewProfileVersion: string;
  private readonly logger: Logger;
  private readonly metrics: MetricsEmitter | undefined;
  private readonly now: () => Date;
  private readonly createId: () => string;

  constructor(deps: WebhookIngestionServiceDeps) {
    this.secretProvider = deps.secretProvider;
    this.repository = deps.repository;
    this.reviewProfileVersion = deps.reviewProfileVersion;
    this.logger = deps.logger;
    this.metrics = deps.metrics;
    this.now = deps.now ?? (() => new Date());
    this.createId = deps.correlationIdFactory ?? createCorrelationId;
  }

  async ingest(request: WebhookIngestionRequest): Promise<WebhookIngestionResponse> {
    const correlationId = this.createId();
    const { signature256, event, deliveryId } = parseWebhookHeaders(request.headers);

    const rawBody = decodeRawWebhookBody(request.body, request.isBase64Encoded ?? false);
    const webhookSecret = await this.secretProvider.getWebhookSecret();

    // Authenticate signature before trusting or validating event/delivery headers (FR-002).
    if (!verifyGitHubWebhookSignature(rawBody, signature256, webhookSecret)) {
      this.metrics?.increment('WebhookSignatureFailure');
      this.logger.warn('Rejected webhook with invalid signature', {
        correlation_id: correlationId,
        delivery_id: deliveryId ?? 'unknown',
        event_type: event ?? 'unknown',
      });
      throw new AppError({
        code: 'WEBHOOK_SIGNATURE_INVALID',
        message: 'Invalid webhook signature.',
        statusCode: 401,
      });
    }

    if (!event || !deliveryId) {
      throw new AppError({
        code: 'WEBHOOK_SIGNATURE_INVALID',
        message: 'Missing required GitHub webhook headers.',
        statusCode: 400,
      });
    }

    let payload: unknown;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new AppError({
        code: 'EVENT_UNSUPPORTED',
        message: 'Webhook payload is not valid JSON.',
        statusCode: 400,
      });
    }

    const log = this.logger.child({
      correlation_id: correlationId,
      delivery_id: deliveryId,
      event_type: event,
    });

    const receivedDate = this.now();
    const receivedAt = receivedDate.toISOString();
    const ttlEpochSeconds = Math.floor(receivedDate.getTime() / 1000) + DELIVERY_TTL_SECONDS;

    switch (event) {
      case 'ping':
        log.info('Received GitHub ping webhook');
        return {
          statusCode: 200,
          outcome: 'pong',
          correlationId,
          deliveryId,
        };

      case 'pull_request':
        return this.handlePullRequest(payload, {
          correlationId,
          deliveryId,
          receivedAt,
          ttlEpochSeconds,
          log,
        });

      case 'installation':
        return this.handleInstallation(payload, {
          correlationId,
          deliveryId,
          receivedAt,
          ttlEpochSeconds,
          log,
        });

      case 'installation_repositories':
        return this.handleInstallationRepositories(payload, {
          correlationId,
          deliveryId,
          receivedAt,
          ttlEpochSeconds,
          log,
        });

      case 'check_run':
        return this.handleCheckRun(payload, {
          correlationId,
          deliveryId,
          receivedAt,
          ttlEpochSeconds,
          log,
        });

      default:
        log.info('Ignored unsupported GitHub event');
        return {
          statusCode: 202,
          outcome: 'ignored',
          correlationId,
          deliveryId,
          reason: 'event_unsupported',
        };
    }
  }

  private async handlePullRequest(
    payload: unknown,
    ctx: {
      correlationId: string;
      deliveryId: string;
      receivedAt: string;
      ttlEpochSeconds: number;
      log: Logger;
    },
  ): Promise<WebhookIngestionResponse> {
    const parsed = PullRequestWebhookSchema.safeParse(payload);
    if (!parsed.success) {
      throw new AppError({
        code: 'EVENT_UNSUPPORTED',
        message: 'Malformed pull_request webhook payload.',
        statusCode: 400,
      });
    }

    const data = parsed.data;
    const prLog = ctx.log.child({
      action: data.action,
      installation_id: data.installation.id,
      repository_id: data.repository.id,
      pull_number: data.pull_request.number,
      head_sha: data.pull_request.head.sha,
    });

    if (data.action === 'closed') {
      // Deduplicate BEFORE mutating PR jobs so redelivering an old `closed` event cannot cancel a reopened PR.
      if (this.repository.hasDelivery && (await this.repository.hasDelivery(ctx.deliveryId))) {
        this.metrics?.increment('WebhookDuplicate');
        prLog.info('Duplicate pull_request.closed delivery acknowledged');
        return {
          statusCode: 200,
          outcome: 'duplicate',
          correlationId: ctx.correlationId,
          deliveryId: ctx.deliveryId,
        };
      }

      const cancelledCount = await this.repository.cancelPendingJobsForPullRequest({
        installationId: data.installation.id,
        repositoryId: data.repository.id,
        pullNumber: data.pull_request.number,
        reason: 'pull_request_closed',
        updatedAt: ctx.receivedAt,
      });

      const deliveryStatus = await this.repository.recordDeliveryOnly({
        deliveryId: ctx.deliveryId,
        eventType: 'pull_request',
        action: data.action,
        receivedAt: ctx.receivedAt,
        ttlEpochSeconds: ctx.ttlEpochSeconds,
      });

      if (deliveryStatus === 'duplicate') {
        this.metrics?.increment('WebhookDuplicate');
        prLog.info('Duplicate pull_request.closed delivery acknowledged');
        return {
          statusCode: 200,
          outcome: 'duplicate',
          correlationId: ctx.correlationId,
          deliveryId: ctx.deliveryId,
        };
      }

      prLog.info('Cancelled queued jobs for closed pull request', {
        cancelled_count: cancelledCount,
      });

      return {
        statusCode: 202,
        outcome: 'cancelled',
        correlationId: ctx.correlationId,
        deliveryId: ctx.deliveryId,
      };
    }

    if (!REVIEWABLE_PR_ACTIONS.has(data.action)) {
      prLog.info('Ignored unsupported pull_request action');
      return {
        statusCode: 202,
        outcome: 'ignored',
        correlationId: ctx.correlationId,
        deliveryId: ctx.deliveryId,
        reason: 'action_unsupported',
      };
    }

    if (data.pull_request.draft && data.action !== 'ready_for_review') {
      prLog.info('Ignored draft pull request');
      return {
        statusCode: 202,
        outcome: 'ignored',
        correlationId: ctx.correlationId,
        deliveryId: ctx.deliveryId,
        reason: 'draft_pr',
      };
    }

    const installationStatus = await this.repository.getInstallationStatus(data.installation.id);
    if (installationStatus === 'suspended' || installationStatus === 'deleted') {
      prLog.info('Ignored pull request for inactive installation', {
        installation_status: installationStatus,
      });
      return {
        statusCode: 202,
        outcome: 'ignored',
        correlationId: ctx.correlationId,
        deliveryId: ctx.deliveryId,
        reason: 'installation_inactive',
      };
    }

    if (this.repository.isRepositoryEnabled) {
      const repoEnabled = await this.repository.isRepositoryEnabled(
        data.installation.id,
        data.repository.id,
      );
      if (!repoEnabled) {
        prLog.info('Ignored pull request for removed/disabled repository');
        return {
          statusCode: 202,
          outcome: 'ignored',
          correlationId: ctx.correlationId,
          deliveryId: ctx.deliveryId,
          reason: 'repository_disabled',
        };
      }
    }

    if (this.repository.isRepositoryConfigEnabled) {
      const configEnabled = await this.repository.isRepositoryConfigEnabled(
        data.installation.id,
        data.repository.id,
      );
      if (!configEnabled) {
        prLog.info('Ignored pull request opted out via RepositoryConfig');
        return {
          statusCode: 202,
          outcome: 'ignored',
          correlationId: ctx.correlationId,
          deliveryId: ctx.deliveryId,
          reason: 'repository_disabled_by_config',
        };
      }
    }

    let reviewId = buildReviewIdentity({
      installationId: data.installation.id,
      repositoryId: data.repository.id,
      pullNumber: data.pull_request.number,
      headSha: data.pull_request.head.sha,
      reviewProfileVersion: this.reviewProfileVersion,
    });
    let outboxId = buildOutboxKey(reviewId);
    let effectiveProfile = this.reviewProfileVersion;

    let txResult = await this.repository.recordDeliveryAndEnqueueReview({
      deliveryId: ctx.deliveryId,
      eventType: 'pull_request',
      action: data.action,
      correlationId: ctx.correlationId,
      reviewId,
      outboxId,
      installationId: data.installation.id,
      repositoryId: data.repository.id,
      repositoryFullName: data.repository.full_name,
      pullNumber: data.pull_request.number,
      headSha: data.pull_request.head.sha,
      baseSha: data.pull_request.base.sha,
      reviewProfileVersion: effectiveProfile,
      receivedAt: ctx.receivedAt,
      deliveryTtlEpochSeconds: ctx.ttlEpochSeconds,
    });

    // If a reopened PR matches a previously CANCELLED job at the same head SHA, enqueue a fresh attempt.
    if (
      txResult.status === 'duplicate' &&
      data.action === 'reopened' &&
      this.repository.getJobStatus
    ) {
      const existingStatus = await this.repository.getJobStatus(reviewId);
      const latestForHead = this.repository.findLatestJobByHeadSha
        ? await this.repository.findLatestJobByHeadSha(
            data.installation.id,
            data.repository.id,
            data.pull_request.head.sha,
          )
        : null;
      const alreadyCompleted =
        latestForHead?.pullNumber === data.pull_request.number &&
        (latestForHead.status === 'COMPLETED' || latestForHead.status === 'COMPLETED_NO_FINDINGS');
      if (existingStatus === 'CANCELLED' && !alreadyCompleted) {
        effectiveProfile = `${this.reviewProfileVersion}-reopen-${ctx.deliveryId}`;
        reviewId = buildReviewIdentity({
          installationId: data.installation.id,
          repositoryId: data.repository.id,
          pullNumber: data.pull_request.number,
          headSha: data.pull_request.head.sha,
          reviewProfileVersion: effectiveProfile,
        });
        outboxId = buildOutboxKey(reviewId);
        txResult = await this.repository.recordDeliveryAndEnqueueReview({
          deliveryId: ctx.deliveryId,
          eventType: 'pull_request',
          action: data.action,
          correlationId: ctx.correlationId,
          reviewId,
          outboxId,
          installationId: data.installation.id,
          repositoryId: data.repository.id,
          repositoryFullName: data.repository.full_name,
          pullNumber: data.pull_request.number,
          headSha: data.pull_request.head.sha,
          baseSha: data.pull_request.base.sha,
          reviewProfileVersion: effectiveProfile,
          receivedAt: ctx.receivedAt,
          deliveryTtlEpochSeconds: ctx.ttlEpochSeconds,
        });
      }
    }

    if (txResult.status === 'duplicate') {
      this.metrics?.increment('WebhookDuplicate');
      prLog.info('Duplicate pull_request delivery acknowledged', { review_id: reviewId });
      return {
        statusCode: 200,
        outcome: 'duplicate',
        correlationId: ctx.correlationId,
        deliveryId: ctx.deliveryId,
        reviewId,
      };
    }

    this.metrics?.increment('WebhookAccepted');
    prLog.info('Accepted pull request review job into outbox', {
      review_id: reviewId,
      outbox_id: outboxId,
    });

    return {
      statusCode: 202,
      outcome: 'accepted',
      correlationId: ctx.correlationId,
      deliveryId: ctx.deliveryId,
      reviewId,
    };
  }

  private async handleInstallation(
    payload: unknown,
    ctx: {
      correlationId: string;
      deliveryId: string;
      receivedAt: string;
      ttlEpochSeconds: number;
      log: Logger;
    },
  ): Promise<WebhookIngestionResponse> {
    const parsed = InstallationWebhookSchema.safeParse(payload);
    if (!parsed.success) {
      throw new AppError({
        code: 'EVENT_UNSUPPORTED',
        message: 'Malformed installation webhook payload.',
        statusCode: 400,
      });
    }

    const data = parsed.data;
    const statusMap: Record<string, InstallationStatus> = {
      created: 'active',
      unsuspend: 'active',
      suspend: 'suspended',
      deleted: 'deleted',
    };

    const nextStatus = statusMap[data.action];
    if (!nextStatus) {
      ctx.log.info('Ignored unsupported installation action', { action: data.action });
      return {
        statusCode: 202,
        outcome: 'ignored',
        correlationId: ctx.correlationId,
        deliveryId: ctx.deliveryId,
        reason: 'action_unsupported',
      };
    }

    const installationRecord = {
      installationId: data.installation.id,
      accountId: data.installation.account.id,
      accountLogin: data.installation.account.login,
      status: nextStatus,
      updatedAt: ctx.receivedAt,
    };
    const initialRepositories =
      data.action === 'created'
        ? data.repositories.map((r) => ({ repositoryId: r.id, fullName: r.full_name }))
        : undefined;
    const deletedTtlEpochSeconds =
      nextStatus === 'deleted'
        ? Math.floor(Date.parse(ctx.receivedAt) / 1000) + DELETED_INSTALLATION_TTL_SECONDS
        : undefined;

    let deliveryStatus: 'recorded' | 'duplicate';
    if (this.repository.recordDeliveryAndUpsertInstallation) {
      deliveryStatus = await this.repository.recordDeliveryAndUpsertInstallation({
        deliveryId: ctx.deliveryId,
        eventType: 'installation',
        action: data.action,
        receivedAt: ctx.receivedAt,
        ttlEpochSeconds: ctx.ttlEpochSeconds,
        installation: installationRecord,
        ...(initialRepositories && initialRepositories.length > 0 ? { initialRepositories } : {}),
        ...(deletedTtlEpochSeconds !== undefined ? { deletedTtlEpochSeconds } : {}),
      });
    } else {
      await this.repository.upsertInstallation(installationRecord);
      if (initialRepositories && initialRepositories.length > 0) {
        await this.repository.updateInstallationRepositories({
          installationId: data.installation.id,
          added: initialRepositories,
          removed: [],
          updatedAt: ctx.receivedAt,
        });
      }
      deliveryStatus = await this.repository.recordDeliveryOnly({
        deliveryId: ctx.deliveryId,
        eventType: 'installation',
        action: data.action,
        receivedAt: ctx.receivedAt,
        ttlEpochSeconds: ctx.ttlEpochSeconds,
      });
    }

    if (deliveryStatus === 'duplicate') {
      this.metrics?.increment('WebhookDuplicate');
      return {
        statusCode: 200,
        outcome: 'duplicate',
        correlationId: ctx.correlationId,
        deliveryId: ctx.deliveryId,
      };
    }

    ctx.log.info('Updated GitHub App installation lifecycle state', {
      installation_id: data.installation.id,
      installation_status: nextStatus,
    });

    return {
      statusCode: 202,
      outcome: 'accepted',
      correlationId: ctx.correlationId,
      deliveryId: ctx.deliveryId,
    };
  }

  private async handleInstallationRepositories(
    payload: unknown,
    ctx: {
      correlationId: string;
      deliveryId: string;
      receivedAt: string;
      ttlEpochSeconds: number;
      log: Logger;
    },
  ): Promise<WebhookIngestionResponse> {
    const parsed = InstallationRepositoriesWebhookSchema.safeParse(payload);
    if (!parsed.success) {
      throw new AppError({
        code: 'EVENT_UNSUPPORTED',
        message: 'Malformed installation_repositories webhook payload.',
        statusCode: 400,
      });
    }

    // Deduplicate BEFORE mutating repository allowlists so redeliveries cannot clobber newer state.
    if (this.repository.hasDelivery && (await this.repository.hasDelivery(ctx.deliveryId))) {
      this.metrics?.increment('WebhookDuplicate');
      return {
        statusCode: 200,
        outcome: 'duplicate',
        correlationId: ctx.correlationId,
        deliveryId: ctx.deliveryId,
      };
    }

    const data = parsed.data;
    if (data.action !== 'added' && data.action !== 'removed') {
      ctx.log.info('Ignoring unsupported installation_repositories action', {
        action: data.action,
      });
      return {
        statusCode: 202,
        outcome: 'ignored',
        correlationId: ctx.correlationId,
        deliveryId: ctx.deliveryId,
        reason: `unsupported_installation_repositories_action:${data.action}`,
      };
    }

    const removedRepos = data.repositories_removed.map((r) => ({
      repositoryId: r.id,
      fullName: r.full_name,
    }));

    // Execute idempotent allowlist update and cancellation BEFORE recording delivery.
    await this.repository.updateInstallationRepositories({
      installationId: data.installation.id,
      added: data.repositories_added.map((r) => ({ repositoryId: r.id, fullName: r.full_name })),
      removed: removedRepos,
      updatedAt: ctx.receivedAt,
    });

    if (this.repository.cancelPendingJobsForRepository) {
      for (const removed of removedRepos) {
        await this.repository.cancelPendingJobsForRepository({
          installationId: data.installation.id,
          repositoryId: removed.repositoryId,
          reason: 'repository_removed',
          updatedAt: ctx.receivedAt,
        });
      }
    }

    const deliveryStatus = await this.repository.recordDeliveryOnly({
      deliveryId: ctx.deliveryId,
      eventType: 'installation_repositories',
      action: data.action,
      receivedAt: ctx.receivedAt,
      ttlEpochSeconds: ctx.ttlEpochSeconds,
    });

    if (deliveryStatus === 'duplicate') {
      this.metrics?.increment('WebhookDuplicate');
      return {
        statusCode: 200,
        outcome: 'duplicate',
        correlationId: ctx.correlationId,
        deliveryId: ctx.deliveryId,
      };
    }

    ctx.log.info('Updated installation repository allowlist', {
      installation_id: data.installation.id,
      added_count: data.repositories_added.length,
      removed_count: data.repositories_removed.length,
    });

    return {
      statusCode: 202,
      outcome: 'accepted',
      correlationId: ctx.correlationId,
      deliveryId: ctx.deliveryId,
    };
  }

  private async handleCheckRun(
    payload: unknown,
    ctx: {
      correlationId: string;
      deliveryId: string;
      receivedAt: string;
      ttlEpochSeconds: number;
      log: Logger;
    },
  ): Promise<WebhookIngestionResponse> {
    const parsed = CheckRunWebhookSchema.safeParse(payload);
    if (!parsed.success) {
      throw new AppError({
        code: 'EVENT_UNSUPPORTED',
        message: 'Malformed check_run webhook payload.',
        statusCode: 400,
      });
    }

    const data = parsed.data;
    if (data.action !== 'rerequested') {
      ctx.log.info('Ignored unsupported check_run action', { action: data.action });
      return {
        statusCode: 202,
        outcome: 'ignored',
        correlationId: ctx.correlationId,
        deliveryId: ctx.deliveryId,
        reason: 'action_unsupported',
      };
    }

    const installationStatus = await this.repository.getInstallationStatus(data.installation.id);
    if (installationStatus === 'suspended' || installationStatus === 'deleted') {
      return {
        statusCode: 202,
        outcome: 'ignored',
        correlationId: ctx.correlationId,
        deliveryId: ctx.deliveryId,
        reason: 'installation_inactive',
      };
    }

    if (this.repository.isRepositoryEnabled) {
      const repoEnabled = await this.repository.isRepositoryEnabled(
        data.installation.id,
        data.repository.id,
      );
      if (!repoEnabled) {
        return {
          statusCode: 202,
          outcome: 'ignored',
          correlationId: ctx.correlationId,
          deliveryId: ctx.deliveryId,
          reason: 'repository_disabled',
        };
      }
    }

    if (this.repository.isRepositoryConfigEnabled) {
      const configEnabled = await this.repository.isRepositoryConfigEnabled(
        data.installation.id,
        data.repository.id,
      );
      if (!configEnabled) {
        return {
          statusCode: 202,
          outcome: 'ignored',
          correlationId: ctx.correlationId,
          deliveryId: ctx.deliveryId,
          reason: 'repository_disabled_by_config',
        };
      }
    }

    let pullNumber = data.check_run.pull_requests[0]?.number;
    let baseSha = data.check_run.pull_requests[0]?.base?.sha;

    // Fork PR check_run webhooks often leave pull_requests empty; fall back to stored job lookup.
    if (pullNumber === undefined && this.repository.findLatestJobByHeadSha) {
      const priorJob = await this.repository.findLatestJobByHeadSha(
        data.installation.id,
        data.repository.id,
        data.check_run.head_sha,
      );
      if (priorJob) {
        pullNumber = priorJob.pullNumber;
        baseSha = baseSha ?? priorJob.baseSha;
      }
    }

    if (pullNumber === undefined) {
      ctx.log.info('Ignored check_run.rerequested without associated pull request');
      return {
        statusCode: 202,
        outcome: 'ignored',
        correlationId: ctx.correlationId,
        deliveryId: ctx.deliveryId,
        reason: 'no_pull_request',
      };
    }

    const rerunProfile = `${this.reviewProfileVersion}-rerun-${ctx.deliveryId}`;
    const reviewId = buildReviewIdentity({
      installationId: data.installation.id,
      repositoryId: data.repository.id,
      pullNumber,
      headSha: data.check_run.head_sha,
      reviewProfileVersion: rerunProfile,
    });
    const outboxId = buildOutboxKey(reviewId);

    const txResult = await this.repository.recordDeliveryAndEnqueueReview({
      deliveryId: ctx.deliveryId,
      eventType: 'check_run',
      action: data.action,
      correlationId: ctx.correlationId,
      reviewId,
      outboxId,
      installationId: data.installation.id,
      repositoryId: data.repository.id,
      repositoryFullName: data.repository.full_name,
      pullNumber,
      headSha: data.check_run.head_sha,
      baseSha: baseSha ?? 'rerequested',
      reviewProfileVersion: rerunProfile,
      receivedAt: ctx.receivedAt,
      deliveryTtlEpochSeconds: ctx.ttlEpochSeconds,
      checkRunId: data.check_run.id,
    });

    if (txResult.status === 'duplicate') {
      this.metrics?.increment('WebhookDuplicate');
      return {
        statusCode: 200,
        outcome: 'duplicate',
        correlationId: ctx.correlationId,
        deliveryId: ctx.deliveryId,
        reviewId,
      };
    }

    this.metrics?.increment('WebhookAccepted');
    ctx.log.info('Enqueued check_run.rerequested review job', {
      review_id: reviewId,
      pull_number: pullNumber,
      check_run_id: data.check_run.id,
    });

    return {
      statusCode: 202,
      outcome: 'accepted',
      correlationId: ctx.correlationId,
      deliveryId: ctx.deliveryId,
      reviewId,
    };
  }
}
