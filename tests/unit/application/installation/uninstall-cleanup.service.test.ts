import { describe, expect, it, vi } from 'vitest';
import type {
  ApplyRetentionTtlInput,
  CancelJobWithTtlInput,
  InstallationCleanupAuditRecord,
  InstallationCleanupRepository,
  InstallationScopedItem,
} from '../../../../src/application/installation/ports.js';
import { UninstallCleanupService } from '../../../../src/application/installation/uninstall-cleanup.service.js';
import type { InstallationStatus } from '../../../../src/domain/installation/types.js';
import { createLogger } from '../../../../src/shared/logger.js';

function createFakeCleanupRepo(params: {
  status: InstallationStatus | null;
  items: InstallationScopedItem[];
}) {
  const deletedKeys: Array<{ pk: string; sk: string }> = [];
  const cancelledJobs: CancelJobWithTtlInput[] = [];
  const ttlUpdates: ApplyRetentionTtlInput[] = [];
  const audits: InstallationCleanupAuditRecord[] = [];

  const repository: InstallationCleanupRepository = {
    getInstallationStatus: vi.fn(() => Promise.resolve(params.status)),
    listInstallationItems: vi.fn(() => Promise.resolve([...params.items])),
    cancelReviewJobWithTtl: vi.fn((input: CancelJobWithTtlInput) => {
      cancelledJobs.push(input);
      return Promise.resolve(true);
    }),
    applyRetentionTtl: vi.fn((input: ApplyRetentionTtlInput) => {
      ttlUpdates.push(input);
      return Promise.resolve();
    }),
    deleteItem: vi.fn((key: { readonly pk: string; readonly sk: string }) => {
      deletedKeys.push(key);
      return Promise.resolve();
    }),
    recordCleanupAudit: vi.fn((record: InstallationCleanupAuditRecord) => {
      audits.push(record);
      return Promise.resolve();
    }),
  };

  return { repository, deletedKeys, cancelledJobs, ttlUpdates, audits };
}

describe('UninstallCleanupService', () => {
  const logger = createLogger({ level: 'error', sink: () => undefined });
  const fixedNow = () => new Date('2026-12-16T12:00:00.000Z');

  it('requires explicit confirmation for non-dry-run cleanup and rejects active CLI targets', async () => {
    const { repository } = createFakeCleanupRepo({ status: 'active', items: [] });
    const service = new UninstallCleanupService({ repository, logger, now: fixedNow });

    await expect(
      service.cleanupInstallation({
        installationId: 101,
        trigger: 'operator_cli',
        initiatedBy: 'oncall-1',
        reason: 'manual purge',
        dryRun: false,
        confirmed: false,
      }),
    ).rejects.toThrow(/confirm/i);

    await expect(
      service.cleanupInstallation({
        installationId: 101,
        trigger: 'operator_cli',
        initiatedBy: 'oncall-1',
        reason: 'manual purge',
        dryRun: false,
        confirmed: true,
      }),
    ).rejects.toThrow(/active/i);
  });

  it('supports dry-run planning without mutating or deleting any records', async () => {
    const { repository, deletedKeys, cancelledJobs, ttlUpdates, audits } = createFakeCleanupRepo({
      status: 'deleted',
      items: [
        { pk: 'repo#101#202', sk: 'METADATA', entityType: 'REPOSITORY_INSTALLATION' },
        { pk: 'outbox#review#101#202#1#sha#1.0.0', sk: 'OUTBOX', entityType: 'OUTBOX' },
        { pk: 'review#101#202#1#sha#1.0.0', sk: 'JOB', entityType: 'REVIEW_JOB', status: 'QUEUED' },
        {
          pk: 'publication#review#101#202#1#sha#1.0.0#v1',
          sk: 'PUBLICATION',
          entityType: 'PUBLICATION',
        },
      ],
    });

    const service = new UninstallCleanupService({ repository, logger, now: fixedNow });
    const result = await service.cleanupInstallation({
      installationId: 101,
      trigger: 'operator_cli',
      initiatedBy: 'oncall-1',
      reason: 'audit check',
      dryRun: true,
      confirmed: false,
    });

    expect(result.dryRun).toBe(true);
    expect(result.planned.repositoriesToDelete).toBe(1);
    expect(result.planned.outboxToDelete).toBe(1);
    expect(result.planned.jobsToCancel).toBe(1);
    expect(result.planned.recordsToSetTtl).toBe(1);
    expect(result.applied).toEqual({
      repositoriesDeleted: 0,
      outboxDeleted: 0,
      jobsCancelled: 0,
      recordsTtlUpdated: 0,
      auditRecorded: false,
    });
    expect(deletedKeys).toHaveLength(0);
    expect(cancelledJobs).toHaveLength(0);
    expect(ttlUpdates).toHaveLength(0);
    expect(audits).toHaveLength(0);
  });

  it('deletes repos and outbox, cancels active jobs, sets bounded TTL on terminal records, and logs audit record', async () => {
    const { repository, deletedKeys, cancelledJobs, ttlUpdates, audits } = createFakeCleanupRepo({
      status: 'deleted',
      items: [
        { pk: 'repo#101#202', sk: 'METADATA', entityType: 'REPOSITORY_INSTALLATION' },
        { pk: 'outbox#review#101#202#1#sha#1.0.0', sk: 'OUTBOX', entityType: 'OUTBOX' },
        { pk: 'review#101#202#1#sha#1.0.0', sk: 'JOB', entityType: 'REVIEW_JOB', status: 'QUEUED' },
        {
          pk: 'review#101#202#2#sha2#1.0.0',
          sk: 'JOB',
          entityType: 'REVIEW_JOB',
          status: 'COMPLETED',
        },
        {
          pk: 'publication#review#101#202#2#sha2#1.0.0#v1',
          sk: 'PUBLICATION',
          entityType: 'PUBLICATION',
        },
      ],
    });

    const service = new UninstallCleanupService({
      repository,
      logger,
      now: fixedNow,
      cleanupIdFactory: () => 'clean-fixed-1',
    });

    const result = await service.cleanupInstallation({
      installationId: 101,
      trigger: 'webhook_uninstall',
      initiatedBy: 'github-installation-deleted-stream',
      reason: 'installation_deleted',
      auditRetentionDays: 30,
      dryRun: false,
      confirmed: true,
    });

    const expectedTtl = Math.floor(fixedNow().getTime() / 1000) + 30 * 86_400;
    expect(result.applied).toEqual({
      repositoriesDeleted: 1,
      outboxDeleted: 1,
      jobsCancelled: 1,
      recordsTtlUpdated: 2,
      auditRecorded: true,
    });
    expect(deletedKeys).toEqual([
      { pk: 'repo#101#202', sk: 'METADATA' },
      { pk: 'outbox#review#101#202#1#sha#1.0.0', sk: 'OUTBOX' },
    ]);
    expect(cancelledJobs).toEqual([
      {
        pk: 'review#101#202#1#sha#1.0.0',
        sk: 'JOB',
        reason: 'INSTALLATION_DELETED',
        updatedAt: '2026-12-16T12:00:00.000Z',
        ttlEpochSeconds: expectedTtl,
      },
    ]);
    expect(ttlUpdates).toHaveLength(2);
    expect(ttlUpdates.some((u) => u.pk === 'installation#101' && u.sk === 'METADATA')).toBe(false);
    expect(audits).toHaveLength(1);
    expect(audits[0]?.cleanupId).toBe('clean-fixed-1');
  });

  it('skips webhook_uninstall cleanly when installation is active again and cleans up REPOSITORY_CONFIG + REVIEW_USAGE', async () => {
    const activeRepo = createFakeCleanupRepo({ status: 'active', items: [] });
    const activeService = new UninstallCleanupService({
      repository: activeRepo.repository,
      logger,
      now: fixedNow,
    });
    const skipped = await activeService.cleanupInstallation({
      installationId: 101,
      trigger: 'webhook_uninstall',
      initiatedBy: 'github-stream',
      reason: 'installation_deleted',
      dryRun: false,
      confirmed: true,
    });
    expect(skipped.applied.auditRecorded).toBe(false);
    expect(activeRepo.deletedKeys).toHaveLength(0);

    const repo = createFakeCleanupRepo({
      status: 'deleted',
      items: [
        { pk: 'repo-config#101#202', sk: 'CONFIG', entityType: 'REPOSITORY_CONFIG' },
        { pk: 'review#101#202#1#sha#1.0.0', sk: 'USAGE', entityType: 'REVIEW_USAGE' },
      ],
    });
    const svc = new UninstallCleanupService({ repository: repo.repository, logger, now: fixedNow });
    const res = await svc.cleanupInstallation({
      installationId: 101,
      trigger: 'webhook_uninstall',
      initiatedBy: 'github-stream',
      reason: 'installation_deleted',
      dryRun: false,
      confirmed: true,
    });
    expect(res.applied.repositoriesDeleted).toBe(1);
    expect(res.applied.recordsTtlUpdated).toBe(1);
    expect(repo.deletedKeys).toEqual([{ pk: 'repo-config#101#202', sk: 'CONFIG' }]);
    expect(repo.ttlUpdates[0]?.sk).toBe('USAGE');
  });

  it('is idempotent when terminal records already have a bounded TTL equal to or shorter than policy', async () => {
    const existingShorterTtl = Math.floor(fixedNow().getTime() / 1000) + 5 * 86_400;
    const { repository, ttlUpdates } = createFakeCleanupRepo({
      status: 'deleted',
      items: [
        {
          pk: 'review#101#202#2#sha2#1.0.0',
          sk: 'JOB',
          entityType: 'REVIEW_JOB',
          status: 'CANCELLED',
          ttl: existingShorterTtl,
        },
      ],
    });

    const service = new UninstallCleanupService({ repository, logger, now: fixedNow });
    const result = await service.cleanupInstallation({
      installationId: 101,
      trigger: 'operator_cli',
      initiatedBy: 'oncall-1',
      reason: 're-verify',
      auditRetentionDays: 30,
      dryRun: false,
      confirmed: true,
    });

    expect(ttlUpdates).toHaveLength(1);
    expect(ttlUpdates[0]).toMatchObject({ pk: 'installation#101', sk: 'METADATA' });
    expect(result.planned.recordsToSetTtl).toBe(0);
  });

  it('applies bounded retention TTL to REVIEW_FINDING and INSTALLATION_BUDGET_BUCKET items', async () => {
    const { repository, ttlUpdates } = createFakeCleanupRepo({
      status: 'deleted',
      items: [
        {
          pk: 'review#101#202#1#sha#1.0.0',
          sk: 'FINDING#f1',
          entityType: 'REVIEW_FINDING',
        },
        {
          pk: 'budget#installation#101',
          sk: 'DAY#2026-12-16',
          entityType: 'INSTALLATION_BUDGET_BUCKET',
        },
      ],
    });

    const service = new UninstallCleanupService({ repository, logger, now: fixedNow });
    const result = await service.cleanupInstallation({
      installationId: 101,
      trigger: 'webhook_uninstall',
      initiatedBy: 'github-stream',
      reason: 'installation_deleted',
      auditRetentionDays: 30,
      dryRun: false,
      confirmed: true,
    });

    expect(result.planned.recordsToSetTtl).toBe(2);
    expect(result.applied.recordsTtlUpdated).toBe(2);
    expect(ttlUpdates.map((u) => u.sk)).toEqual(['FINDING#f1', 'DAY#2026-12-16']);
  });
});
