import { describe, expect, it, vi } from 'vitest';
import { createUninstallCleanupHandler } from '../../../src/handlers/uninstall-cleanup.handler.js';
import { createLogger } from '../../../src/shared/logger.js';

describe('createUninstallCleanupHandler', () => {
  const logger = createLogger({ level: 'error', sink: () => undefined });

  it('triggers cleanup only for deleted INSTALLATION stream records and deduplicates batch IDs', async () => {
    const cleanupInstallation = vi.fn().mockResolvedValue({
      dryRun: false,
    });

    const handler = createUninstallCleanupHandler({
      cleanupService: { cleanupInstallation },
      logger,
    });

    const result = await handler({
      Records: [
        {
          eventID: 'evt-1',
          eventName: 'MODIFY',
          dynamodb: {
            NewImage: {
              entityType: { S: 'INSTALLATION' },
              installationId: { N: '101' },
              status: { S: 'deleted' },
            },
          },
        },
        {
          eventID: 'evt-2',
          eventName: 'MODIFY',
          dynamodb: {
            NewImage: {
              entityType: { S: 'INSTALLATION' },
              installationId: { N: '101' },
              status: { S: 'deleted' },
            },
          },
        },
        {
          eventID: 'evt-3',
          eventName: 'MODIFY',
          dynamodb: {
            NewImage: {
              entityType: { S: 'INSTALLATION' },
              installationId: { N: '202' },
              status: { S: 'active' },
            },
          },
        },
        {
          eventID: 'evt-4',
          eventName: 'INSERT',
          dynamodb: {
            NewImage: {
              entityType: { S: 'OUTBOX' },
              installationId: { N: '101' },
            },
          },
        },
        {
          eventID: 'evt-5-already-deleted',
          eventName: 'MODIFY',
          dynamodb: {
            OldImage: { status: { S: 'deleted' } },
            NewImage: {
              entityType: { S: 'INSTALLATION' },
              installationId: { N: '303' },
              status: { S: 'deleted' },
            },
          },
        },
      ],
    });

    expect(result).toEqual({ batchItemFailures: [] });
    expect(cleanupInstallation).toHaveBeenCalledTimes(1);
    expect(cleanupInstallation).toHaveBeenCalledWith({
      installationId: 101,
      trigger: 'webhook_uninstall',
      initiatedBy: 'github-installation-deleted-stream',
      reason: 'installation_deleted',
      dryRun: false,
      confirmed: true,
    });
  });

  it('reports partial batchItemFailures when cleanup throws for an installation', async () => {
    const cleanupInstallation = vi
      .fn()
      .mockRejectedValueOnce(new Error('Transient DynamoDB throttling'))
      .mockResolvedValueOnce({ dryRun: false });

    const handler = createUninstallCleanupHandler({
      cleanupService: { cleanupInstallation },
      logger,
    });

    const result = await handler({
      Records: [
        {
          eventID: 'evt-fail',
          eventName: 'MODIFY',
          dynamodb: {
            SequenceNumber: 'seq-fail-101',
            NewImage: {
              entityType: { S: 'INSTALLATION' },
              installationId: { N: '101' },
              status: { S: 'deleted' },
            },
          },
        },
        {
          eventID: 'evt-ok',
          eventName: 'INSERT',
          dynamodb: {
            SequenceNumber: 'seq-ok-202',
            NewImage: {
              entityType: { S: 'INSTALLATION' },
              installationId: { N: '202' },
              status: { S: 'deleted' },
            },
          },
        },
      ],
    });

    expect(result).toEqual({
      batchItemFailures: [{ itemIdentifier: 'seq-fail-101' }],
    });
  });
});
