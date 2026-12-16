import { describe, expect, it } from 'vitest';
import { OutboxReconcilerService } from '../../../../src/application/webhook/outbox-reconciler.service.js';
import type {
  OutboxRepository,
  PendingOutboxItem,
  ReviewQueueMessage,
  ReviewQueuePublisher,
} from '../../../../src/application/webhook/ports.js';
import { createLogger } from '../../../../src/shared/logger.js';

describe('OutboxReconcilerService', () => {
  it('re-dispatches stale pending outbox items and tracks failures without aborting batch', async () => {
    const items: PendingOutboxItem[] = [
      {
        outboxId: 'outbox#1',
        createdAt: '2026-12-16T00:00:00.000Z',
        attemptCount: 0,
        message: {
          reviewId: 'review#1',
          outboxId: 'outbox#1',
          deliveryId: 'del-1',
          correlationId: 'corr-1',
          installationId: 1,
          repositoryId: 2,
          repositoryFullName: 'Ph4n70mC0de/demo',
          pullNumber: 10,
          headSha: 'sha-1',
          baseSha: 'sha-0',
          reviewProfileVersion: '1.0.0',
          enqueuedAt: '2026-12-16T00:00:00.000Z',
        },
      },
      {
        outboxId: 'outbox#2',
        createdAt: '2026-12-16T00:01:00.000Z',
        attemptCount: 1,
        message: {
          reviewId: 'review#2',
          outboxId: 'outbox#2',
          deliveryId: 'del-2',
          correlationId: 'corr-2',
          installationId: 1,
          repositoryId: 2,
          repositoryFullName: 'Ph4n70mC0de/demo',
          pullNumber: 11,
          headSha: 'sha-2',
          baseSha: 'sha-0',
          reviewProfileVersion: '1.0.0',
          enqueuedAt: '2026-12-16T00:01:00.000Z',
        },
      },
    ];

    const published: ReviewQueueMessage[] = [];
    const dispatched: string[] = [];
    const incremented: string[] = [];

    const outboxRepository: OutboxRepository = {
      async listPendingOutboxItems() {
        return Promise.resolve(items);
      },
      async markDispatched(outboxId) {
        dispatched.push(outboxId);
        return Promise.resolve();
      },
      async incrementAttempt(outboxId) {
        incremented.push(outboxId);
        return Promise.resolve();
      },
    };

    const publisher: ReviewQueuePublisher = {
      async publish(msg) {
        if (msg.outboxId === 'outbox#2') {
          throw new Error('SQS timeout');
        }
        published.push(msg);
        return Promise.resolve();
      },
    };

    const service = new OutboxReconcilerService({
      outboxRepository,
      publisher,
      logger: createLogger({ level: 'error', sink: () => undefined }),
      staleAfterMs: 60_000,
    });

    const summary = await service.reconcile(new Date('2026-12-16T00:05:00.000Z'));

    expect(summary).toEqual({ scanned: 2, dispatched: 1, failed: 1 });
    expect(published.map((m) => m.outboxId)).toEqual(['outbox#1']);
    expect(dispatched).toEqual(['outbox#1']);
    expect(incremented).toEqual(['outbox#2']);
  });
});
