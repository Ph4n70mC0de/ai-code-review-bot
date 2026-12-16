import {
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { DynamoDbWebhookRepository } from '../../../../src/adapters/persistence/dynamodb-webhook.repository.js';

describe('DynamoDbWebhookRepository', () => {
  it('writes delivery, review job, and outbox atomically via TransactWriteCommand', async () => {
    const send = vi.fn().mockResolvedValue({});
    const repo = new DynamoDbWebhookRepository({
      docClient: { send },
      tableName: 'TestReviewJobsTable',
    });

    const result = await repo.recordDeliveryAndEnqueueReview({
      deliveryId: 'del-123',
      eventType: 'pull_request',
      action: 'opened',
      correlationId: 'corr-123',
      reviewId: 'review#10#20#3#sha#1.0.0',
      outboxId: 'outbox#review#10#20#3#sha#1.0.0',
      installationId: 10,
      repositoryId: 20,
      repositoryFullName: 'Ph4n70mC0de/demo',
      pullNumber: 3,
      headSha: 'sha',
      baseSha: 'base',
      reviewProfileVersion: '1.0.0',
      receivedAt: '2026-12-16T00:00:00.000Z',
      deliveryTtlEpochSeconds: 1800000000,
    });

    expect(result).toEqual({
      status: 'created',
      reviewId: 'review#10#20#3#sha#1.0.0',
      outboxId: 'outbox#review#10#20#3#sha#1.0.0',
    });

    expect(send).toHaveBeenCalledTimes(1);
    const cmd = send.mock.calls[0]?.[0] as TransactWriteCommand;
    expect(cmd).toBeInstanceOf(TransactWriteCommand);
    expect(cmd.input.TransactItems).toHaveLength(3);

    const deliveryPut = cmd.input.TransactItems?.[0]?.Put;
    const jobPut = cmd.input.TransactItems?.[1]?.Put;
    const outboxPut = cmd.input.TransactItems?.[2]?.Put;

    expect(deliveryPut?.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(deliveryPut?.Item?.['pk']).toBe('delivery#del-123');
    expect(deliveryPut?.Item?.['ttl']).toBe(1800000000);

    expect(jobPut?.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(jobPut?.Item?.['status']).toBe('QUEUED');
    expect(jobPut?.Item?.['gsi1pk']).toBe('PR#10#20#3');
    expect(jobPut?.Item?.['gsi2pk']).toBe('install-items#10');
    expect(jobPut?.Item?.['gsi2sk']).toBe('JOB#review#10#20#3#sha#1.0.0');

    expect(outboxPut?.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(outboxPut?.Item?.['entityType']).toBe('OUTBOX');
    expect(outboxPut?.Item?.['gsi1pk']).toBe('OUTBOX#PENDING');
    expect(outboxPut?.Item?.['gsi2pk']).toBe('install-items#10');
    expect(outboxPut?.Item?.['gsi2sk']).toBe('OUTBOX#outbox#review#10#20#3#sha#1.0.0');
  });

  it('returns duplicate when TransactWriteCommand fails with ConditionalCheckFailed', async () => {
    const cancelErr = Object.assign(new Error('Transaction cancelled'), {
      name: 'TransactionCanceledException',
      CancellationReasons: [{ Code: 'ConditionalCheckFailed' }, { Code: 'None' }, { Code: 'None' }],
    });
    const send = vi.fn().mockRejectedValue(cancelErr);
    const repo = new DynamoDbWebhookRepository({
      docClient: { send },
      tableName: 'TestReviewJobsTable',
    });

    const result = await repo.recordDeliveryAndEnqueueReview({
      deliveryId: 'del-dup',
      eventType: 'pull_request',
      action: 'opened',
      correlationId: 'corr-dup',
      reviewId: 'review#10#20#3#sha#1.0.0',
      outboxId: 'outbox#review#10#20#3#sha#1.0.0',
      installationId: 10,
      repositoryId: 20,
      repositoryFullName: 'Ph4n70mC0de/demo',
      pullNumber: 3,
      headSha: 'sha',
      baseSha: 'base',
      reviewProfileVersion: '1.0.0',
      receivedAt: '2026-12-16T00:00:00.000Z',
      deliveryTtlEpochSeconds: 1800000000,
    });

    expect(result).toEqual({
      status: 'duplicate',
      reviewId: 'review#10#20#3#sha#1.0.0',
      outboxId: 'outbox#review#10#20#3#sha#1.0.0',
    });
  });

  it('marks outbox items dispatched and removes sparse GSI1 attributes', async () => {
    const send = vi.fn().mockResolvedValue({});
    const repo = new DynamoDbWebhookRepository({
      docClient: { send },
      tableName: 'TestReviewJobsTable',
    });

    await repo.markDispatched('outbox#review#1', '2026-12-16T00:01:00.000Z');

    const cmd = send.mock.calls[0]?.[0] as UpdateCommand;
    expect(cmd).toBeInstanceOf(UpdateCommand);
    expect(cmd.input.UpdateExpression).toContain('REMOVE gsi1pk, gsi1sk');
  });

  it('queries pending outbox items via GSI1 without table scans', async () => {
    const send = vi.fn().mockResolvedValue({
      Items: [
        {
          outboxId: 'outbox#1',
          createdAt: '2026-12-16T00:00:00.000Z',
          attemptCount: 0,
          payload: {
            reviewId: 'review#1',
            outboxId: 'outbox#1',
            deliveryId: 'del-1',
            correlationId: 'corr-1',
            installationId: 1,
            repositoryId: 2,
            repositoryFullName: 'Ph4n70mC0de/demo',
            pullNumber: 1,
            headSha: 'sha-1',
            baseSha: 'sha-0',
            reviewProfileVersion: '1.0.0',
            enqueuedAt: '2026-12-16T00:00:00.000Z',
          },
        },
      ],
    });
    const repo = new DynamoDbWebhookRepository({
      docClient: { send },
      tableName: 'TestReviewJobsTable',
    });

    const items = await repo.listPendingOutboxItems('2026-12-16T00:05:00.000Z', 25);
    expect(items).toHaveLength(1);
    expect(items[0]?.outboxId).toBe('outbox#1');

    const cmd = send.mock.calls[0]?.[0] as QueryCommand;
    expect(cmd).toBeInstanceOf(QueryCommand);
    expect(cmd.input.IndexName).toBe('GSI1');
    expect(cmd.input.ExpressionAttributeValues?.[':gsi1pk']).toBe('OUTBOX#PENDING');
  });

  it('cancels queued PR jobs via GSI1 query and conditional updates', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        Items: [{ pk: 'review#1#2#3#sha#1.0.0', sk: 'JOB', status: 'QUEUED' }],
      })
      .mockResolvedValueOnce({});

    const repo = new DynamoDbWebhookRepository({
      docClient: { send },
      tableName: 'TestReviewJobsTable',
    });

    const count = await repo.cancelPendingJobsForPullRequest({
      installationId: 1,
      repositoryId: 2,
      pullNumber: 3,
      reason: 'pull_request_closed',
      updatedAt: '2026-12-16T00:05:00.000Z',
    });

    expect(count).toBe(1);
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(QueryCommand);
    expect(send.mock.calls[1]?.[0]).toBeInstanceOf(UpdateCommand);
  });

  it('records delivery-only entries conditionally without failing on duplicate', async () => {
    const send = vi.fn().mockResolvedValueOnce({});
    const repo = new DynamoDbWebhookRepository({
      docClient: { send },
      tableName: 'TestReviewJobsTable',
    });

    const res = await repo.recordDeliveryOnly({
      deliveryId: 'del-1',
      eventType: 'installation',
      action: 'created',
      receivedAt: '2026-12-16T00:00:00.000Z',
      ttlEpochSeconds: 1800000000,
    });
    expect(res).toBe('recorded');
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(PutCommand);
  });
});
