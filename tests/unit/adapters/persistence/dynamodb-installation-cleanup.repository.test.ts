import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { DynamoDbInstallationCleanupRepository } from '../../../../src/adapters/persistence/dynamodb-installation-cleanup.repository.js';

describe('DynamoDbInstallationCleanupRepository', () => {
  it('queries GSI2 across pages without using table scans', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        Items: [
          {
            pk: 'repo#101#202',
            sk: 'METADATA',
            entityType: 'REPOSITORY_INSTALLATION',
          },
        ],
        LastEvaluatedKey: { pk: 'repo#101#202', sk: 'METADATA' },
      })
      .mockResolvedValueOnce({
        Items: [
          {
            pk: 'review#101#202#1#sha#1.0.0',
            sk: 'JOB',
            entityType: 'REVIEW_JOB',
            status: 'QUEUED',
            ttl: 1900000000,
          },
        ],
      });

    const repo = new DynamoDbInstallationCleanupRepository({
      docClient: { send },
      tableName: 'TestReviewJobsTable',
    });

    const items = await repo.listInstallationItems(101);
    expect(items).toHaveLength(2);
    expect(items[0]).toEqual({
      pk: 'repo#101#202',
      sk: 'METADATA',
      entityType: 'REPOSITORY_INSTALLATION',
    });
    expect(items[1]).toEqual({
      pk: 'review#101#202#1#sha#1.0.0',
      sk: 'JOB',
      entityType: 'REVIEW_JOB',
      status: 'QUEUED',
      ttl: 1900000000,
    });

    const q1 = send.mock.calls[0]?.[0] as QueryCommand;
    expect(q1).toBeInstanceOf(QueryCommand);
    expect(q1.input.IndexName).toBe('GSI2');
    expect(q1.input.ExpressionAttributeValues?.[':gsi2pk']).toBe('install-items#101');
  });

  it('executes conditional job cancellation, TTL updates, deletes, status lookups, and audit records', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ Item: { status: 'deleted' } })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});

    const repo = new DynamoDbInstallationCleanupRepository({
      docClient: { send },
      tableName: 'TestReviewJobsTable',
    });

    expect(await repo.getInstallationStatus(101)).toBe('deleted');
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(GetCommand);

    const cancelled = await repo.cancelReviewJobWithTtl({
      pk: 'review#101#202#1#sha#1.0.0',
      sk: 'JOB',
      reason: 'INSTALLATION_DELETED',
      updatedAt: '2026-12-16T12:00:00.000Z',
      ttlEpochSeconds: 1800000000,
    });
    expect(cancelled).toBe(true);
    expect(send.mock.calls[1]?.[0]).toBeInstanceOf(UpdateCommand);

    await repo.applyRetentionTtl({
      pk: 'publication#review#101#202#1#sha#1.0.0#v1',
      sk: 'PUBLICATION',
      ttlEpochSeconds: 1800000000,
      updatedAt: '2026-12-16T12:00:00.000Z',
    });
    expect(send.mock.calls[2]?.[0]).toBeInstanceOf(UpdateCommand);

    await repo.deleteItem({ pk: 'repo#101#202', sk: 'METADATA' });
    expect(send.mock.calls[3]?.[0]).toBeInstanceOf(DeleteCommand);

    await repo.recordCleanupAudit({
      cleanupId: 'clean-1',
      installationId: 101,
      trigger: 'webhook_uninstall',
      initiatedBy: 'stream',
      reason: 'installation_deleted',
      executedAt: '2026-12-16T12:00:00.000Z',
      repositoriesDeletedCount: 1,
      outboxDeletedCount: 0,
      jobsCancelledCount: 1,
      recordsTtlUpdatedCount: 1,
      auditTtlEpochSeconds: 1805000000,
    });
    expect(send.mock.calls[4]?.[0]).toBeInstanceOf(PutCommand);
  });
});
