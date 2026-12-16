import { describe, expect, it } from 'vitest';
import type {
  ApplyRetentionTtlInput,
  CancelJobWithTtlInput,
  InstallationCleanupAuditRecord,
  InstallationCleanupRepository,
  InstallationScopedItem,
} from '../../src/application/installation/ports.js';
import { UninstallCleanupService } from '../../src/application/installation/uninstall-cleanup.service.js';
import { DlqReplayService } from '../../src/application/operations/dlq-replay.service.js';
import type {
  DlqMessage,
  DlqQueueAdapter,
  OperatorReplayRepository,
  OperatorReplayResetInput,
} from '../../src/application/operations/ports.js';
import type { ReviewQueueMessage } from '../../src/application/webhook/ports.js';
import { computeGitHubSignature256 } from '../../src/application/webhook/signature.js';
import { WebhookIngestionService } from '../../src/application/webhook/webhook-ingestion.service.js';
import type { InstallationRecord } from '../../src/domain/installation/types.js';
import { isCancellableOnUninstall } from '../../src/domain/review/state-machine.js';
import type { PublicationRecord, ReviewJobRecord } from '../../src/domain/review/types.js';
import { createUninstallCleanupHandler } from '../../src/handlers/uninstall-cleanup.handler.js';
import { createLogger } from '../../src/shared/logger.js';

interface StoredOutboxEntry {
  pk: string;
  installationId: number;
  message: ReviewQueueMessage;
}

class InMemoryOperationsStore implements OperatorReplayRepository, InstallationCleanupRepository {
  readonly installations = new Map<number, InstallationRecord>();
  readonly repositories = new Map<string, { installationId: number; repositoryId: number }>();
  readonly jobs = new Map<string, ReviewJobRecord & { ttl?: number | undefined }>();
  readonly outbox = new Map<string, StoredOutboxEntry>();
  readonly publications = new Map<string, PublicationRecord & { ttl?: number | undefined }>();
  readonly cleanupAudits: InstallationCleanupAuditRecord[] = [];
  readonly deliveries = new Set<string>();

  getInstallationStatus(installationId: number) {
    return Promise.resolve(this.installations.get(installationId)?.status ?? null);
  }

  getById(reviewId: string) {
    return Promise.resolve(this.jobs.get(reviewId) ?? null);
  }

  getPublication(reviewId: string, publicationVersion: string) {
    return Promise.resolve(this.publications.get(`${reviewId}#${publicationVersion}`) ?? null);
  }

  recordReplayMetadata() {
    return Promise.resolve();
  }

  resetForOperatorReplay(input: OperatorReplayResetInput) {
    const job = this.jobs.get(input.reviewId);
    if (
      !job ||
      !['QUEUED', 'FAILED_RETRYABLE', 'FAILED_PERMANENT', 'PARTIAL'].includes(job.status)
    ) {
      return Promise.resolve({ applied: false as const, reason: 'conflict' as const });
    }
    const updated: ReviewJobRecord = {
      ...job,
      status: 'QUEUED',
      updatedAt: input.replayedAt,
      replayMetadata: {
        replayedBy: input.replayedBy,
        reason: input.reason,
        replayedAt: input.replayedAt,
      },
    };
    this.jobs.set(input.reviewId, updated);
    return Promise.resolve({ applied: true as const, job: updated });
  }

  listInstallationItems(installationId: number): Promise<InstallationScopedItem[]> {
    const items: InstallationScopedItem[] = [];
    for (const [pk, repo] of this.repositories.entries()) {
      if (repo.installationId === installationId) {
        items.push({ pk, sk: 'METADATA', entityType: 'REPOSITORY_INSTALLATION' });
      }
    }
    for (const [pk, entry] of this.outbox.entries()) {
      if (entry.installationId === installationId) {
        items.push({ pk, sk: 'OUTBOX', entityType: 'OUTBOX' });
      }
    }
    for (const [pk, job] of this.jobs.entries()) {
      if (job.installationId === installationId) {
        items.push({
          pk,
          sk: 'JOB',
          entityType: 'REVIEW_JOB',
          status: job.status,
          ...(job.ttl !== undefined ? { ttl: job.ttl } : {}),
        });
      }
    }
    for (const [key, pub] of this.publications.entries()) {
      if (pub.reviewId.startsWith(`review#${String(installationId)}#`)) {
        items.push({
          pk: `publication#${key}`,
          sk: 'PUBLICATION',
          entityType: 'PUBLICATION',
          ...(pub.ttl !== undefined ? { ttl: pub.ttl } : {}),
        });
      }
    }
    return Promise.resolve(items);
  }

  cancelReviewJobWithTtl(input: CancelJobWithTtlInput): Promise<boolean> {
    const job = this.jobs.get(input.pk);
    if (!job || !isCancellableOnUninstall(job.status)) {
      return Promise.resolve(false);
    }
    this.jobs.set(input.pk, {
      ...job,
      status: 'CANCELLED',
      lastErrorCode: input.reason,
      updatedAt: input.updatedAt,
      ttl: input.ttlEpochSeconds,
    });
    return Promise.resolve(true);
  }

  applyRetentionTtl(input: ApplyRetentionTtlInput): Promise<void> {
    const job = this.jobs.get(input.pk);
    if (job) {
      this.jobs.set(input.pk, { ...job, ttl: input.ttlEpochSeconds, updatedAt: input.updatedAt });
      return Promise.resolve();
    }
    for (const [key, pub] of this.publications.entries()) {
      if (`publication#${key}` === input.pk) {
        this.publications.set(key, { ...pub, ttl: input.ttlEpochSeconds });
      }
    }
    return Promise.resolve();
  }

  deleteItem(key: { readonly pk: string; readonly sk: string }): Promise<void> {
    if (key.sk === 'METADATA') {
      this.repositories.delete(key.pk);
    } else if (key.sk === 'OUTBOX') {
      this.outbox.delete(key.pk);
    }
    return Promise.resolve();
  }

  recordCleanupAudit(record: InstallationCleanupAuditRecord): Promise<void> {
    this.cleanupAudits.push(record);
    return Promise.resolve();
  }
}

describe('Operator recovery and uninstall cleanup integration', () => {
  const logger = createLogger({ level: 'error', sink: () => undefined });
  const webhookSecret = 'ops-int-secret';

  it('replays failed jobs safely, prevents duplicate replay after publication, and executes stream uninstall cleanup', async () => {
    const store = new InMemoryOperationsStore();
    const installationId = 303;
    const reviewId = 'review#303#404#9#sha9#1.0.0';
    const queueMsg: ReviewQueueMessage = {
      reviewId,
      outboxId: `outbox#${reviewId}`,
      deliveryId: 'del-ops-1',
      correlationId: 'corr-ops-1',
      installationId,
      repositoryId: 404,
      repositoryFullName: 'acme/ops-repo',
      pullNumber: 9,
      headSha: 'sha9',
      baseSha: 'base1',
      reviewProfileVersion: '1.0.0',
      enqueuedAt: '2026-12-16T05:00:00.000Z',
    };

    store.installations.set(installationId, {
      installationId,
      accountId: 800,
      accountLogin: 'acme',
      status: 'active',
      updatedAt: '2026-12-16T04:00:00.000Z',
    });
    store.repositories.set('repo#303#404', { installationId, repositoryId: 404 });
    store.jobs.set(reviewId, {
      reviewId,
      deliveryId: 'del-ops-1',
      correlationId: 'corr-ops-1',
      installationId,
      repositoryId: 404,
      repositoryFullName: 'acme/ops-repo',
      pullNumber: 9,
      headSha: 'sha9',
      baseSha: 'base1',
      reviewProfileVersion: '1.0.0',
      status: 'FAILED_PERMANENT',
      attemptCount: 3,
      createdAt: '2026-12-16T05:00:00.000Z',
      updatedAt: '2026-12-16T05:05:00.000Z',
      lastErrorCode: 'AI_PROVIDER_UNAVAILABLE',
    });

    const dlqMessages: DlqMessage[] = [
      { messageId: 'dlq-1', receiptHandle: 'rh-1', body: JSON.stringify(queueMsg) },
    ];
    const mainQueue: ReviewQueueMessage[] = [];

    const dlqAdapter: DlqQueueAdapter = {
      receiveBatch: () => Promise.resolve([...dlqMessages]),
      sendToMainQueue: (msg) => {
        mainQueue.push(msg);
        return Promise.resolve();
      },
      deleteFromDlq: (rh) => {
        const idx = dlqMessages.findIndex((m) => m.receiptHandle === rh);
        if (idx >= 0) {
          dlqMessages.splice(idx, 1);
        }
        return Promise.resolve();
      },
      releaseVisibility: () => Promise.resolve(),
    };

    const replayService = new DlqReplayService({
      queue: dlqAdapter,
      repository: store,
      logger,
    });

    // Step 1: Operator inspects/dry-runs first
    const dryRun = await replayService.execute({
      mode: 'replay',
      maxMessages: 10,
      dryRun: true,
      confirmed: false,
    });
    expect(dryRun.eligibleCount).toBe(1);
    expect(mainQueue).toHaveLength(0);

    // Step 2: Operator confirms live replay
    const live = await replayService.execute({
      mode: 'replay',
      maxMessages: 10,
      dryRun: false,
      confirmed: true,
      replayedBy: 'oncall-sre',
      reason: 'provider recovered',
    });
    expect(live.replayedCount).toBe(1);
    expect(mainQueue).toHaveLength(1);
    expect(dlqMessages).toHaveLength(0);
    expect(store.jobs.get(reviewId)?.status).toBe('QUEUED');

    // Step 3: App is uninstalled via signed webhook -> triggers UninstallCleanup Lambda stream
    const ingestionService = new WebhookIngestionService({
      secretProvider: { getWebhookSecret: () => Promise.resolve(webhookSecret) },
      repository: {
        getInstallationStatus: (id) => store.getInstallationStatus(id),
        upsertInstallation: (rec) => {
          store.installations.set(rec.installationId, rec);
          return Promise.resolve();
        },
        updateInstallationRepositories: () => Promise.resolve(),
        recordDeliveryOnly: (input) => {
          if (store.deliveries.has(input.deliveryId)) {
            return Promise.resolve('duplicate');
          }
          store.deliveries.add(input.deliveryId);
          return Promise.resolve('recorded');
        },
        recordDeliveryAndEnqueueReview: () => {
          throw new Error('Unexpected enqueue');
        },
        cancelPendingJobsForPullRequest: () => Promise.resolve(0),
      },
      reviewProfileVersion: '1.0.0',
      logger,
    });

    const uninstallPayload = JSON.stringify({
      action: 'deleted',
      installation: { id: installationId, account: { id: 800, login: 'acme' } },
    });
    const sig = computeGitHubSignature256(Buffer.from(uninstallPayload, 'utf8'), webhookSecret);

    const webhookRes = await ingestionService.ingest({
      headers: {
        'x-github-event': 'installation',
        'x-github-delivery': 'del-uninstall-303',
        'x-hub-signature-256': sig,
      },
      body: uninstallPayload,
    });
    expect(webhookRes.statusCode).toBe(202);
    expect(await store.getInstallationStatus(installationId)).toBe('deleted');

    const cleanupHandler = createUninstallCleanupHandler({
      cleanupService: new UninstallCleanupService({
        repository: store,
        logger,
        now: () => new Date('2026-12-16T12:00:00.000Z'),
      }),
      logger,
    });

    const streamRes = await cleanupHandler({
      Records: [
        {
          eventID: 'stream-uninstall-1',
          eventName: 'MODIFY',
          dynamodb: {
            NewImage: {
              entityType: { S: 'INSTALLATION' },
              installationId: { N: String(installationId) },
              status: { S: 'deleted' },
            },
          },
        },
      ],
    });
    expect(streamRes.batchItemFailures).toEqual([]);
    expect(store.repositories.size).toBe(0);
    expect(store.jobs.get(reviewId)?.status).toBe('CANCELLED');
    expect(store.jobs.get(reviewId)?.ttl).toBeGreaterThan(0);
    expect(store.cleanupAudits).toHaveLength(1);

    // Step 4: Any stale DLQ copy for this uninstalled installation is rejected by replay
    dlqMessages.push({
      messageId: 'dlq-stale-after-uninstall',
      receiptHandle: 'rh-stale',
      body: JSON.stringify(queueMsg),
    });
    const blockedReplay = await replayService.execute({
      mode: 'replay',
      maxMessages: 10,
      dryRun: false,
      confirmed: true,
      replayedBy: 'oncall-sre',
      reason: 'stale retry check',
    });
    expect(blockedReplay.replayedCount).toBe(0);
    expect(blockedReplay.items[0]?.outcome).toBe('skipped_installation_inactive');
  });
});
