import {
  DeleteCommand,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type {
  ApplyRetentionTtlInput,
  CancelJobWithTtlInput,
  InstallationCleanupAuditRecord,
  InstallationCleanupRepository,
  InstallationItemEntityType,
  InstallationScopedItem,
} from '../../application/installation/ports.js';
import type { InstallationStatus } from '../../domain/installation/types.js';
import {
  buildInstallationCleanupAuditKey,
  buildInstallationItemsGsiKey,
  buildInstallationKey,
} from '../../domain/review/idempotency.js';
import type { ReviewJobState } from '../../domain/review/types.js';
import type { DynamoDocumentClientLike } from './dynamodb-webhook.repository.js';

export interface DynamoDbInstallationCleanupRepositoryOptions {
  readonly docClient: DynamoDocumentClientLike;
  readonly tableName: string;
}

function isConditionalCheckFailed(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  return (error as { name?: unknown }).name === 'ConditionalCheckFailedException';
}

function isInstallationEntityType(value: unknown): value is InstallationItemEntityType {
  return (
    value === 'REPOSITORY_INSTALLATION' ||
    value === 'REPOSITORY_CONFIG' ||
    value === 'REVIEW_JOB' ||
    value === 'REVIEW_FINDING' ||
    value === 'OUTBOX' ||
    value === 'PUBLICATION' ||
    value === 'REVIEW_USAGE' ||
    value === 'INSTALLATION_BUDGET_BUCKET' ||
    value === 'UNIQUE_PR_WEEK'
  );
}

/**
 * DynamoDB GSI2-indexed repository for installation cleanup without table scans.
 */
export class DynamoDbInstallationCleanupRepository implements InstallationCleanupRepository {
  private readonly docClient: DynamoDocumentClientLike;
  private readonly tableName: string;

  constructor(options: DynamoDbInstallationCleanupRepositoryOptions) {
    this.docClient = options.docClient;
    this.tableName = options.tableName;
  }

  async getInstallationStatus(installationId: number): Promise<InstallationStatus | null> {
    const key = buildInstallationKey(installationId);
    const result = (await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: key, sk: 'METADATA' },
      }),
    )) as { Item?: { status?: InstallationStatus | undefined } | undefined };

    return result.Item?.status ?? null;
  }

  async listInstallationItems(installationId: number): Promise<InstallationScopedItem[]> {
    const gsi2pk = buildInstallationItemsGsiKey(installationId);
    const items: InstallationScopedItem[] = [];
    let exclusiveStartKey: Record<string, unknown> | undefined;

    do {
      const response = (await this.docClient.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: 'GSI2',
          KeyConditionExpression: 'gsi2pk = :gsi2pk',
          ExpressionAttributeValues: {
            ':gsi2pk': gsi2pk,
          },
          ...(exclusiveStartKey !== undefined ? { ExclusiveStartKey: exclusiveStartKey } : {}),
        }),
      )) as {
        Items?: Array<Record<string, unknown>> | undefined;
        LastEvaluatedKey?: Record<string, unknown> | undefined;
      };

      for (const raw of response.Items ?? []) {
        if (
          typeof raw['pk'] !== 'string' ||
          typeof raw['sk'] !== 'string' ||
          !isInstallationEntityType(raw['entityType'])
        ) {
          continue;
        }
        items.push({
          pk: raw['pk'],
          sk: raw['sk'],
          entityType: raw['entityType'],
          ...(typeof raw['status'] === 'string' ? { status: raw['status'] as ReviewJobState } : {}),
          ...(typeof raw['ttl'] === 'number' ? { ttl: raw['ttl'] } : {}),
        });
      }

      exclusiveStartKey = response.LastEvaluatedKey;
    } while (exclusiveStartKey !== undefined);

    return items;
  }

  async cancelReviewJobWithTtl(input: CancelJobWithTtlInput): Promise<boolean> {
    try {
      await this.docClient.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk: input.pk, sk: input.sk },
          UpdateExpression:
            'SET #status = :cancelled, cancelReason = :reason, #ttl = :ttl, updatedAt = :now',
          ConditionExpression: '#status IN (:s0, :s1, :s2, :s3, :s4, :s5, :s6)',
          ExpressionAttributeNames: {
            '#status': 'status',
            '#ttl': 'ttl',
          },
          ExpressionAttributeValues: {
            ':cancelled': 'CANCELLED',
            ':reason': input.reason,
            ':ttl': input.ttlEpochSeconds,
            ':now': input.updatedAt,
            ':s0': 'RECEIVED',
            ':s1': 'QUEUED',
            ':s2': 'FETCHING_CONTEXT',
            ':s3': 'ANALYZING',
            ':s4': 'VALIDATING',
            ':s5': 'PUBLISHING',
            ':s6': 'FAILED_RETRYABLE',
          },
        }),
      );
      return true;
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        return false;
      }
      throw error;
    }
  }

  async applyRetentionTtl(input: ApplyRetentionTtlInput): Promise<void> {
    try {
      await this.docClient.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk: input.pk, sk: input.sk },
          UpdateExpression: 'SET #ttl = :ttl, updatedAt = :now',
          ConditionExpression: 'attribute_exists(pk)',
          ExpressionAttributeNames: {
            '#ttl': 'ttl',
          },
          ExpressionAttributeValues: {
            ':ttl': input.ttlEpochSeconds,
            ':now': input.updatedAt,
          },
        }),
      );
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        return;
      }
      throw error;
    }
  }

  async deleteItem(key: { readonly pk: string; readonly sk: string }): Promise<void> {
    await this.docClient.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: { pk: key.pk, sk: key.sk },
      }),
    );
  }

  async recordCleanupAudit(record: InstallationCleanupAuditRecord): Promise<void> {
    const pk = buildInstallationCleanupAuditKey(record.installationId, record.cleanupId);
    await this.docClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          pk,
          sk: 'CLEANUP_AUDIT',
          entityType: 'INSTALLATION_CLEANUP_AUDIT',
          ...record,
          ttl: record.auditTtlEpochSeconds,
        },
        ConditionExpression: 'attribute_not_exists(pk)',
      }),
    );
  }
}
