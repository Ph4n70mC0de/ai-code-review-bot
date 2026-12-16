import { GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { DynamoDbReviewJobRepository } from '../../../../src/adapters/persistence/dynamodb-review-job.repository.js';

describe('DynamoDbReviewJobRepository', () => {
  it('loads ReviewJobRecord by ID or returns null when absent', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        Item: {
          reviewId: 'review#1#2#3#sha#1.0.0',
          deliveryId: 'del-1',
          correlationId: 'corr-1',
          installationId: 1,
          repositoryId: 2,
          repositoryFullName: 'Ph4n70mC0de/demo',
          pullNumber: 3,
          headSha: 'sha',
          baseSha: 'base',
          reviewProfileVersion: '1.0.0',
          status: 'QUEUED',
          attemptCount: 0,
          createdAt: '2026-12-16T00:00:00.000Z',
          updatedAt: '2026-12-16T00:00:00.000Z',
        },
      })
      .mockResolvedValueOnce({});

    const repo = new DynamoDbReviewJobRepository({
      docClient: { send },
      tableName: 'TestReviewJobsTable',
    });

    const found = await repo.getById('review#1#2#3#sha#1.0.0');
    expect(found?.status).toBe('QUEUED');
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(GetCommand);

    const missing = await repo.getById('review#missing');
    expect(missing).toBeNull();
  });

  it('rejects illegal transitions locally before hitting DynamoDB', async () => {
    const send = vi.fn();
    const repo = new DynamoDbReviewJobRepository({
      docClient: { send },
      tableName: 'TestReviewJobsTable',
    });

    await expect(
      repo.transition({
        reviewId: 'review#1',
        from: 'COMPLETED',
        to: 'QUEUED',
        updatedAt: '2026-12-16T00:01:00.000Z',
      }),
    ).rejects.toThrow(/illegal/i);
    expect(send).not.toHaveBeenCalled();
  });

  it('applies conditional transition updates and detects concurrent state conflicts', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        Attributes: {
          reviewId: 'review#1',
          deliveryId: 'del-1',
          correlationId: 'corr-1',
          installationId: 1,
          repositoryId: 2,
          repositoryFullName: 'Ph4n70mC0de/demo',
          pullNumber: 3,
          headSha: 'sha',
          baseSha: 'base',
          reviewProfileVersion: '1.0.0',
          status: 'FETCHING_CONTEXT',
          attemptCount: 1,
          createdAt: '2026-12-16T00:00:00.000Z',
          updatedAt: '2026-12-16T00:01:00.000Z',
        },
      })
      .mockRejectedValueOnce(
        Object.assign(new Error('Conditional check failed'), {
          name: 'ConditionalCheckFailedException',
        }),
      );

    const repo = new DynamoDbReviewJobRepository({
      docClient: { send },
      tableName: 'TestReviewJobsTable',
    });

    const ok = await repo.transition({
      reviewId: 'review#1',
      from: 'QUEUED',
      to: 'FETCHING_CONTEXT',
      updatedAt: '2026-12-16T00:01:00.000Z',
      incrementAttempt: true,
    });

    expect(ok.applied).toBe(true);
    if (ok.applied) {
      expect(ok.job.status).toBe('FETCHING_CONTEXT');
      expect(ok.job.attemptCount).toBe(1);
    }

    const updateCmd = send.mock.calls[0]?.[0] as UpdateCommand;
    expect(updateCmd).toBeInstanceOf(UpdateCommand);
    expect(updateCmd.input.ConditionExpression).toBe('#status = :expectedFrom');

    const conflict = await repo.transition({
      reviewId: 'review#1',
      from: 'QUEUED',
      to: 'FETCHING_CONTEXT',
      updatedAt: '2026-12-16T00:01:00.000Z',
    });

    expect(conflict).toEqual({ applied: false, reason: 'conflict' });
  });

  it('records publication idempotently using attribute_not_exists(pk) and retrieves publication', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(
        Object.assign(new Error('Already exists'), {
          name: 'ConditionalCheckFailedException',
        }),
      )
      .mockResolvedValueOnce({
        Item: {
          reviewId: 'review#1',
          publicationVersion: 'v1',
          headSha: 'sha-1',
          outcome: 'COMPLETED',
          publishedAt: '2026-12-16T00:02:00.000Z',
          checkRunId: 999,
        },
      });

    const repo = new DynamoDbReviewJobRepository({
      docClient: { send },
      tableName: 'TestReviewJobsTable',
    });

    const first = await repo.recordPublicationIfAbsent({
      reviewId: 'review#1',
      publicationVersion: 'v1',
      headSha: 'sha-1',
      outcome: 'COMPLETED',
      publishedAt: '2026-12-16T00:02:00.000Z',
      checkRunId: 999,
    });
    expect(first).toBe('recorded');
    const putCmd = send.mock.calls[0]?.[0] as PutCommand;
    expect(putCmd).toBeInstanceOf(PutCommand);
    expect(putCmd.input.ConditionExpression).toBe('attribute_not_exists(pk)');
    expect(putCmd.input.Item?.['pk']).toBe('publication#review#1#v1');

    const dup = await repo.recordPublicationIfAbsent({
      reviewId: 'review#1',
      publicationVersion: 'v1',
      headSha: 'sha-1',
      outcome: 'COMPLETED',
      publishedAt: '2026-12-16T00:02:00.000Z',
    });
    expect(dup).toBe('already_published');

    const pub = await repo.getPublication('review#1', 'v1');
    expect(pub?.checkRunId).toBe(999);
    expect(pub?.outcome).toBe('COMPLETED');
  });

  it('records operator replay metadata via UpdateCommand', async () => {
    const send = vi.fn().mockResolvedValue({});
    const repo = new DynamoDbReviewJobRepository({
      docClient: { send },
      tableName: 'TestReviewJobsTable',
    });

    await repo.recordReplayMetadata({
      reviewId: 'review#1',
      replayedBy: 'operator-1',
      reason: 'dlq_replay_after_outage',
      replayedAt: '2026-12-16T00:05:00.000Z',
    });

    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(UpdateCommand);
  });

  it('attaches gsi2pk/gsi2sk on recordPublicationIfAbsent when reviewId encodes installationId', async () => {
    const send = vi.fn().mockResolvedValueOnce({});
    const repo = new DynamoDbReviewJobRepository({
      docClient: { send },
      tableName: 'TestReviewJobsTable',
    });

    await repo.recordPublicationIfAbsent({
      reviewId: 'review#101#202#17#sha#1.0.0',
      publicationVersion: 'v1',
      headSha: 'sha',
      outcome: 'COMPLETED',
      publishedAt: '2026-12-16T00:02:00.000Z',
    });

    const putCmd = send.mock.calls[0]?.[0] as PutCommand;
    expect(putCmd.input.Item?.['gsi2pk']).toBe('install-items#101');
    expect(putCmd.input.Item?.['gsi2sk']).toBe(
      'PUBLICATION#publication#review#101#202#17#sha#1.0.0#v1',
    );
  });

  it('resets job to QUEUED conditionally on resetForOperatorReplay and reports conflicts', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        Attributes: {
          reviewId: 'review#101#202#17#sha#1.0.0',
          deliveryId: 'del-1',
          correlationId: 'corr-1',
          installationId: 101,
          repositoryId: 202,
          repositoryFullName: 'acme/widget',
          pullNumber: 17,
          headSha: 'sha',
          baseSha: 'base',
          reviewProfileVersion: '1.0.0',
          status: 'QUEUED',
          attemptCount: 3,
          createdAt: '2026-12-16T00:00:00.000Z',
          updatedAt: '2026-12-16T02:00:00.000Z',
        },
      })
      .mockRejectedValueOnce(
        Object.assign(new Error('Conditional check failed'), {
          name: 'ConditionalCheckFailedException',
        }),
      );

    const repo = new DynamoDbReviewJobRepository({
      docClient: { send },
      tableName: 'TestReviewJobsTable',
    });

    const applied = await repo.resetForOperatorReplay({
      reviewId: 'review#101#202#17#sha#1.0.0',
      replayedBy: 'oncall-1',
      reason: 'outage recovery',
      replayedAt: '2026-12-16T02:00:00.000Z',
    });
    expect(applied.applied).toBe(true);
    const updateCmd = send.mock.calls[0]?.[0] as UpdateCommand;
    expect(updateCmd.input.ConditionExpression).toContain('#status IN');

    const conflict = await repo.resetForOperatorReplay({
      reviewId: 'review#101#202#17#sha#1.0.0',
      replayedBy: 'oncall-1',
      reason: 'outage recovery',
      replayedAt: '2026-12-16T02:00:00.000Z',
    });
    expect(conflict).toEqual({ applied: false, reason: 'conflict' });
  });
});
