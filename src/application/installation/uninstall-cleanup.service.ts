import { randomUUID } from 'node:crypto';
import { isCancellableOnUninstall } from '../../domain/review/state-machine.js';
import type { Logger } from '../../shared/logger.js';
import type { InstallationCleanupRepository } from './ports.js';

const DEFAULT_AUDIT_RETENTION_DAYS = 30;
const AUDIT_RECORD_RETENTION_DAYS = 90;
const SECONDS_PER_DAY = 86_400;

export interface CleanupInstallationInput {
  readonly installationId: number;
  readonly trigger: 'webhook_uninstall' | 'operator_cli';
  readonly initiatedBy: string;
  readonly reason: string;
  readonly auditRetentionDays?: number | undefined;
  readonly dryRun: boolean;
  readonly confirmed: boolean;
}

export interface CleanupInstallationResult {
  readonly cleanupId: string;
  readonly installationId: number;
  readonly dryRun: boolean;
  readonly confirmed: boolean;
  readonly installationStatus: string | null;
  readonly planned: {
    readonly totalItemsDiscovered: number;
    readonly repositoriesToDelete: number;
    readonly outboxToDelete: number;
    readonly jobsToCancel: number;
    readonly recordsToSetTtl: number;
  };
  readonly applied: {
    readonly repositoriesDeleted: number;
    readonly outboxDeleted: number;
    readonly jobsCancelled: number;
    readonly recordsTtlUpdated: number;
    readonly auditRecorded: boolean;
  };
  readonly targetTtlEpochSeconds: number;
  readonly executedAt: string;
}

export interface UninstallCleanupServiceDeps {
  readonly repository: InstallationCleanupRepository;
  readonly logger: Logger;
  readonly now?: (() => Date) | undefined;
  readonly cleanupIdFactory?: (() => string) | undefined;
}

/**
 * Executes auditable, idempotent data cleanup upon GitHub App uninstallation or operator request:
 * - Immediately deletes `REPOSITORY_INSTALLATION` and `OUTBOX` records.
 * - Cancels any non-terminal `REVIEW_JOB` items and sets bounded retention TTLs.
 * - Applies bounded retention TTLs on terminal `REVIEW_JOB` and `PUBLICATION` records.
 * - Records an immutable `INSTALLATION_CLEANUP_AUDIT` trail entry.
 */
export class UninstallCleanupService {
  private readonly repository: InstallationCleanupRepository;
  private readonly logger: Logger;
  private readonly now: () => Date;
  private readonly cleanupIdFactory: () => string;

  constructor(deps: UninstallCleanupServiceDeps) {
    this.repository = deps.repository;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => new Date());
    this.cleanupIdFactory = deps.cleanupIdFactory ?? (() => randomUUID());
  }

  async cleanupInstallation(input: CleanupInstallationInput): Promise<CleanupInstallationResult> {
    if (!Number.isInteger(input.installationId) || input.installationId <= 0) {
      throw new Error('installationId must be a positive integer.');
    }

    if (!input.dryRun && !input.confirmed) {
      throw new Error(
        'Destructive installation cleanup requires explicit confirmation (confirmed=true / --confirm).',
      );
    }

    const retentionDays = input.auditRetentionDays ?? DEFAULT_AUDIT_RETENTION_DAYS;
    if (!Number.isInteger(retentionDays) || retentionDays < 1 || retentionDays > 365) {
      throw new Error('auditRetentionDays must be an integer between 1 and 365.');
    }

    const installationStatus = await this.repository.getInstallationStatus(input.installationId);
    if (installationStatus === 'active' && !input.dryRun) {
      if (input.trigger === 'operator_cli') {
        throw new Error(
          `Refusing destructive cleanup while installation ${String(input.installationId)} is active (trigger=${input.trigger}).`,
        );
      }
      // Out-of-order delayed stream record after reinstall: skip cleanly instead of looping into DLQ.
      const currentDate = this.now();
      const executedAt = currentDate.toISOString();
      const targetTtlEpochSeconds =
        Math.floor(currentDate.getTime() / 1000) + retentionDays * SECONDS_PER_DAY;
      this.logger.warn('Skipping webhook_uninstall cleanup because installation is active again', {
        installation_id: input.installationId,
        trigger: input.trigger,
      });
      return {
        cleanupId: this.cleanupIdFactory(),
        installationId: input.installationId,
        dryRun: false,
        confirmed: input.confirmed,
        installationStatus,
        planned: {
          totalItemsDiscovered: 0,
          repositoriesToDelete: 0,
          outboxToDelete: 0,
          jobsToCancel: 0,
          recordsToSetTtl: 0,
        },
        applied: {
          repositoriesDeleted: 0,
          outboxDeleted: 0,
          jobsCancelled: 0,
          recordsTtlUpdated: 0,
          auditRecorded: false,
        },
        targetTtlEpochSeconds,
        executedAt,
      };
    }

    const items = await this.repository.listInstallationItems(input.installationId);
    const currentDate = this.now();
    const executedAt = currentDate.toISOString();
    const nowEpoch = Math.floor(currentDate.getTime() / 1000);
    const targetTtlEpochSeconds = nowEpoch + retentionDays * SECONDS_PER_DAY;
    const auditTtlEpochSeconds = nowEpoch + AUDIT_RECORD_RETENTION_DAYS * SECONDS_PER_DAY;
    const cleanupId = this.cleanupIdFactory();

    const reposToDelete = items.filter(
      (item) =>
        item.entityType === 'REPOSITORY_INSTALLATION' || item.entityType === 'REPOSITORY_CONFIG',
    );
    const outboxToDelete = items.filter((item) => item.entityType === 'OUTBOX');
    const jobsToCancel = items.filter(
      (item) =>
        item.entityType === 'REVIEW_JOB' &&
        item.status !== undefined &&
        isCancellableOnUninstall(item.status),
    );
    const recordsToSetTtl = items.filter((item) => {
      if (
        item.entityType === 'PUBLICATION' ||
        item.entityType === 'REVIEW_FINDING' ||
        item.entityType === 'REVIEW_USAGE' ||
        item.entityType === 'INSTALLATION_BUDGET_BUCKET' ||
        item.entityType === 'UNIQUE_PR_WEEK'
      ) {
        return item.ttl === undefined || item.ttl > targetTtlEpochSeconds;
      }
      if (
        item.entityType === 'REVIEW_JOB' &&
        item.status !== undefined &&
        !isCancellableOnUninstall(item.status)
      ) {
        return item.ttl === undefined || item.ttl > targetTtlEpochSeconds;
      }
      return false;
    });

    if (input.dryRun) {
      return {
        cleanupId,
        installationId: input.installationId,
        dryRun: true,
        confirmed: input.confirmed,
        installationStatus,
        planned: {
          totalItemsDiscovered: items.length,
          repositoriesToDelete: reposToDelete.length,
          outboxToDelete: outboxToDelete.length,
          jobsToCancel: jobsToCancel.length,
          recordsToSetTtl: recordsToSetTtl.length,
        },
        applied: {
          repositoriesDeleted: 0,
          outboxDeleted: 0,
          jobsCancelled: 0,
          recordsTtlUpdated: 0,
          auditRecorded: false,
        },
        targetTtlEpochSeconds,
        executedAt,
      };
    }

    let repositoriesDeleted = 0;
    for (const repo of reposToDelete) {
      await this.repository.deleteItem({ pk: repo.pk, sk: repo.sk });
      repositoriesDeleted += 1;
    }

    let outboxDeleted = 0;
    for (const outbox of outboxToDelete) {
      await this.repository.deleteItem({ pk: outbox.pk, sk: outbox.sk });
      outboxDeleted += 1;
    }

    let jobsCancelled = 0;
    let recordsTtlUpdated = 0;
    for (const job of jobsToCancel) {
      const applied = await this.repository.cancelReviewJobWithTtl({
        pk: job.pk,
        sk: job.sk,
        reason: 'INSTALLATION_DELETED',
        updatedAt: executedAt,
        ttlEpochSeconds: targetTtlEpochSeconds,
      });
      if (applied) {
        jobsCancelled += 1;
      } else {
        // Job transitioned to terminal concurrently; still apply retention TTL.
        await this.repository.applyRetentionTtl({
          pk: job.pk,
          sk: job.sk,
          ttlEpochSeconds: targetTtlEpochSeconds,
          updatedAt: executedAt,
        });
        recordsTtlUpdated += 1;
      }
    }

    for (const record of recordsToSetTtl) {
      await this.repository.applyRetentionTtl({
        pk: record.pk,
        sk: record.sk,
        ttlEpochSeconds: targetTtlEpochSeconds,
        updatedAt: executedAt,
      });
      recordsTtlUpdated += 1;
    }

    // Only operator CLI updates the INSTALLATION metadata TTL directly (avoiding stream recursion on webhook_uninstall).
    if (input.trigger === 'operator_cli') {
      await this.repository.applyRetentionTtl({
        pk: `installation#${String(input.installationId)}`,
        sk: 'METADATA',
        ttlEpochSeconds: targetTtlEpochSeconds,
        updatedAt: executedAt,
      });
    }

    await this.repository.recordCleanupAudit({
      cleanupId,
      installationId: input.installationId,
      trigger: input.trigger,
      initiatedBy: input.initiatedBy,
      reason: input.reason,
      executedAt,
      repositoriesDeletedCount: repositoriesDeleted,
      outboxDeletedCount: outboxDeleted,
      jobsCancelledCount: jobsCancelled,
      recordsTtlUpdatedCount: recordsTtlUpdated,
      auditTtlEpochSeconds,
    });

    this.logger.info('Completed installation data cleanup and retention pass', {
      installation_id: input.installationId,
      cleanup_id: cleanupId,
      trigger: input.trigger,
      repositories_deleted: repositoriesDeleted,
      outbox_deleted: outboxDeleted,
      jobs_cancelled: jobsCancelled,
      records_ttl_updated: recordsTtlUpdated,
    });

    return {
      cleanupId,
      installationId: input.installationId,
      dryRun: false,
      confirmed: true,
      installationStatus,
      planned: {
        totalItemsDiscovered: items.length,
        repositoriesToDelete: reposToDelete.length,
        outboxToDelete: outboxToDelete.length,
        jobsToCancel: jobsToCancel.length,
        recordsToSetTtl: recordsToSetTtl.length,
      },
      applied: {
        repositoriesDeleted,
        outboxDeleted,
        jobsCancelled,
        recordsTtlUpdated,
        auditRecorded: true,
      },
      targetTtlEpochSeconds,
      executedAt,
    };
  }
}
