import type { InstallationStatus } from '../../domain/installation/types.js';
import type { ReviewJobState } from '../../domain/review/types.js';

export type InstallationItemEntityType =
  | 'REPOSITORY_INSTALLATION'
  | 'REPOSITORY_CONFIG'
  | 'REVIEW_JOB'
  | 'REVIEW_FINDING'
  | 'OUTBOX'
  | 'PUBLICATION'
  | 'REVIEW_USAGE'
  | 'INSTALLATION_BUDGET_BUCKET'
  | 'UNIQUE_PR_WEEK';

export interface InstallationScopedItem {
  readonly pk: string;
  readonly sk: string;
  readonly entityType: InstallationItemEntityType;
  readonly status?: ReviewJobState | undefined;
  readonly ttl?: number | undefined;
}

export interface InstallationCleanupAuditRecord {
  readonly cleanupId: string;
  readonly installationId: number;
  readonly trigger: 'webhook_uninstall' | 'operator_cli';
  readonly initiatedBy: string;
  readonly reason: string;
  readonly executedAt: string;
  readonly repositoriesDeletedCount: number;
  readonly outboxDeletedCount: number;
  readonly jobsCancelledCount: number;
  readonly recordsTtlUpdatedCount: number;
  readonly auditTtlEpochSeconds: number;
}

export interface CancelJobWithTtlInput {
  readonly pk: string;
  readonly sk: string;
  readonly reason: string;
  readonly updatedAt: string;
  readonly ttlEpochSeconds: number;
}

export interface ApplyRetentionTtlInput {
  readonly pk: string;
  readonly sk: string;
  readonly ttlEpochSeconds: number;
  readonly updatedAt: string;
}

export interface InstallationCleanupRepository {
  getInstallationStatus(installationId: number): Promise<InstallationStatus | null>;
  listInstallationItems(installationId: number): Promise<InstallationScopedItem[]>;
  cancelReviewJobWithTtl(input: CancelJobWithTtlInput): Promise<boolean>;
  applyRetentionTtl(input: ApplyRetentionTtlInput): Promise<void>;
  deleteItem(key: { readonly pk: string; readonly sk: string }): Promise<void>;
  recordCleanupAudit(record: InstallationCleanupAuditRecord): Promise<void>;
}
