import { describe, expect, it } from 'vitest';
import { OutboxDispatcherService } from '../../../../src/application/webhook/outbox-dispatcher.service.js';
import type {
  OutboxRepository,
  ReviewQueueMessage,
  ReviewQueuePublisher,
} from '../../../../src/application/webhook/ports.js';
import { createLogger } from '../../../../src/shared/logger.js';

function makeOutboxInsertRecord(
  eventId: string,
  reviewId: string,
  outboxId: string,
  sequenceNumber?: string,
) {
  return {
    eventID: eventId,
    eventName: 'INSERT' as const,
    dynamodb: {
      ...(sequenceNumber !== undefined ? { SequenceNumber: sequenceNumber } : {}),
      NewImage: {
        entityType: { S: 'OUTBOX' },
        outboxId: { S: outboxId },
        reviewId: { S: reviewId },
        deliveryId: { S: `del-${eventId}` },
        correlationId: { S: `corr-${eventId}` },
        installationId: { N: '1001' },
        repositoryId: { N: '2002' },
        repositoryFullName: { S: 'Ph4n70mC0de/demo' },
        pullNumber: { N: '42' },
        headSha: { S: 'sha-head' },
        baseSha: { S: 'sha-base' },
        reviewProfileVersion: { S: '1.0.0' },
        enqueuedAt: { S: '2026-12-16T00:00:00.000Z' },
      },
    },
  };
}

describe('OutboxDispatcherService', () => {
  it('publishes OUTBOX INSERT records to SQS, marks dispatched, and reports only partial failures', async () => {
    const published: ReviewQueueMessage[] = [];
    const marked: string[] = [];

    const publisher: ReviewQueuePublisher = {
      async publish(message) {
        if (message.reviewId === 'rev-fail') {
          throw new Error('Transient SQS error');
        }
        published.push(message);
        return Promise.resolve();
      },
    };

    const outboxRepository: OutboxRepository = {
      async markDispatched(outboxId) {
        marked.push(outboxId);
        return Promise.resolve();
      },
      async incrementAttempt() {
        return Promise.resolve();
      },
      async listPendingOutboxItems() {
        return Promise.resolve([]);
      },
    };

    const service = new OutboxDispatcherService({
      publisher,
      outboxRepository,
      logger: createLogger({ level: 'error', sink: () => undefined }),
    });

    const result = await service.dispatchBatch({
      Records: [
        makeOutboxInsertRecord('evt-1', 'rev-ok-1', 'outbox#rev-ok-1', 'seq-1'),
        makeOutboxInsertRecord('evt-2', 'rev-fail', 'outbox#rev-fail', 'seq-2'),
        makeOutboxInsertRecord('evt-3', 'rev-ok-2', 'outbox#rev-ok-2', 'seq-3'),
        {
          eventID: 'evt-4',
          eventName: 'MODIFY',
          dynamodb: { NewImage: { entityType: { S: 'REVIEW_JOB' } } },
        },
      ],
    });

    expect(published.map((m) => m.reviewId)).toEqual(['rev-ok-1', 'rev-ok-2']);
    expect(marked).toEqual(['outbox#rev-ok-1', 'outbox#rev-ok-2']);
    expect(result).toEqual({
      batchItemFailures: [{ itemIdentifier: 'seq-2' }],
    });
  });
});
