import {
  GetCommand,
  PutCommand,
  QueryCommand,
  TransactWriteCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type {
  CancelPullRequestJobsInput,
  EnqueueReviewInput,
  OutboxRepository,
  PendingOutboxItem,
  RecordDeliveryAndEnqueueResult,
  RecordDeliveryOnlyInput,
  UpdateInstallationRepositoriesInput,
  WebhookIngestionRepository,
} from '../../application/webhook/ports.js';
import type { InstallationRecord, InstallationStatus } from '../../domain/installation/types.js';
import {
  buildDeliveryKey,
  buildInstallationItemsGsiKey,
  buildInstallationKey,
  buildPullRequestJobsGsiKey,
  buildRepositoryInstallationKey,
} from '../../domain/review/idempotency.js';
import { ReviewQueueMessageSchema } from '../../schemas/webhook.schema.js';

export interface DynamoDocumentClientLike {
  send(command: object): Promise<unknown>;
}

export interface DynamoDbWebhookRepositoryOptions {
  readonly docClient: DynamoDocumentClientLike;
  readonly tableName: string;
}

interface TransactionCancellationReason {
  readonly Code?: string | undefined;
}

function isConditionalFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const err = error as {
    name?: unknown;
    CancellationReasons?: readonly TransactionCancellationReason[] | undefined;
  };
  if (err.name === 'ConditionalCheckFailedException') {
    return true;
  }
  if (err.name === 'TransactionCanceledException' && Array.isArray(err.CancellationReasons)) {
    const reasons: readonly TransactionCancellationReason[] = err.CancellationReasons;
    return reasons.some((reason) => reason.Code === 'ConditionalCheckFailed');
  }
  return false;
}

/**
 * DynamoDB implementation of webhook ingestion, delivery idempotency, and transactional outbox persistence.
 */
export class DynamoDbWebhookRepository implements WebhookIngestionRepository, OutboxRepository {
  private readonly docClient: DynamoDocumentClientLike;
  private readonly tableName: string;

  constructor(options: DynamoDbWebhookRepositoryOptions) {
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

  async upsertInstallation(record: InstallationRecord): Promise<void> {
    const key = buildInstallationKey(record.installationId);
    await this.docClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          pk: key,
          sk: 'METADATA',
          entityType: 'INSTALLATION',
          installationId: record.installationId,
          accountId: record.accountId,
          accountLogin: record.accountLogin,
          status: record.status,
          updatedAt: record.updatedAt,
        },
      }),
    );
  }

  async updateInstallationRepositories(input: UpdateInstallationRepositoriesInput): Promise<void> {
    const gsi2pk = buildInstallationItemsGsiKey(input.installationId);
    for (const repo of input.added) {
      const pk = buildRepositoryInstallationKey(input.installationId, repo.repositoryId);
      await this.docClient.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            pk,
            sk: 'METADATA',
            entityType: 'REPOSITORY_INSTALLATION',
            installationId: input.installationId,
            repositoryId: repo.repositoryId,
            fullName: repo.fullName,
            enabled: true,
            updatedAt: input.updatedAt,
            gsi2pk,
            gsi2sk: `REPO#${String(repo.repositoryId)}`,
          },
        }),
      );
    }

    for (const repo of input.removed) {
      const pk = buildRepositoryInstallationKey(input.installationId, repo.repositoryId);
      await this.docClient.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            pk,
            sk: 'METADATA',
            entityType: 'REPOSITORY_INSTALLATION',
            installationId: input.installationId,
            repositoryId: repo.repositoryId,
            fullName: repo.fullName,
            enabled: false,
            updatedAt: input.updatedAt,
            gsi2pk,
            gsi2sk: `REPO#${String(repo.repositoryId)}`,
          },
        }),
      );
    }
  }

  async recordDeliveryOnly(input: RecordDeliveryOnlyInput): Promise<'recorded' | 'duplicate'> {
    const deliveryKey = buildDeliveryKey(input.deliveryId);
    try {
      await this.docClient.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            pk: deliveryKey,
            sk: 'DELIVERY',
            entityType: 'DELIVERY',
            deliveryId: input.deliveryId,
            eventType: input.eventType,
            action: input.action,
            receivedAt: input.receivedAt,
            ttl: input.ttlEpochSeconds,
          },
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
      return 'recorded';
    } catch (error) {
      if (isConditionalFailure(error)) {
        return 'duplicate';
      }
      throw error;
    }
  }

  async recordDeliveryAndEnqueueReview(
    input: EnqueueReviewInput,
  ): Promise<RecordDeliveryAndEnqueueResult> {
    const deliveryKey = buildDeliveryKey(input.deliveryId);
    const prGsiKey = buildPullRequestJobsGsiKey(
      input.installationId,
      input.repositoryId,
      input.pullNumber,
    );
    const installationGsiKey = buildInstallationItemsGsiKey(input.installationId);

    const queuePayload = {
      reviewId: input.reviewId,
      outboxId: input.outboxId,
      deliveryId: input.deliveryId,
      correlationId: input.correlationId,
      installationId: input.installationId,
      repositoryId: input.repositoryId,
      repositoryFullName: input.repositoryFullName,
      pullNumber: input.pullNumber,
      headSha: input.headSha,
      baseSha: input.baseSha,
      reviewProfileVersion: input.reviewProfileVersion,
      enqueuedAt: input.receivedAt,
    };

    try {
      await this.docClient.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  pk: deliveryKey,
                  sk: 'DELIVERY',
                  entityType: 'DELIVERY',
                  deliveryId: input.deliveryId,
                  eventType: input.eventType,
                  action: input.action,
                  reviewId: input.reviewId,
                  receivedAt: input.receivedAt,
                  ttl: input.deliveryTtlEpochSeconds,
                },
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  pk: input.reviewId,
                  sk: 'JOB',
                  entityType: 'REVIEW_JOB',
                  reviewId: input.reviewId,
                  deliveryId: input.deliveryId,
                  correlationId: input.correlationId,
                  installationId: input.installationId,
                  repositoryId: input.repositoryId,
                  repositoryFullName: input.repositoryFullName,
                  pullNumber: input.pullNumber,
                  headSha: input.headSha,
                  baseSha: input.baseSha,
                  reviewProfileVersion: input.reviewProfileVersion,
                  status: 'QUEUED',
                  attemptCount: 0,
                  createdAt: input.receivedAt,
                  updatedAt: input.receivedAt,
                  gsi1pk: prGsiKey,
                  gsi1sk: `${input.receivedAt}#${input.reviewId}`,
                  gsi2pk: installationGsiKey,
                  gsi2sk: `JOB#${input.reviewId}`,
                },
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
            {
              Put: {
                TableName: this.tableName,
                Item: {
                  pk: input.outboxId,
                  sk: 'OUTBOX',
                  entityType: 'OUTBOX',
                  outboxId: input.outboxId,
                  reviewId: input.reviewId,
                  deliveryId: input.deliveryId,
                  correlationId: input.correlationId,
                  installationId: input.installationId,
                  repositoryId: input.repositoryId,
                  repositoryFullName: input.repositoryFullName,
                  pullNumber: input.pullNumber,
                  headSha: input.headSha,
                  baseSha: input.baseSha,
                  reviewProfileVersion: input.reviewProfileVersion,
                  enqueuedAt: input.receivedAt,
                  status: 'PENDING',
                  attemptCount: 0,
                  createdAt: input.receivedAt,
                  payload: queuePayload,
                  gsi1pk: 'OUTBOX#PENDING',
                  gsi1sk: `${input.receivedAt}#${input.outboxId}`,
                  gsi2pk: installationGsiKey,
                  gsi2sk: `OUTBOX#${input.outboxId}`,
                },
                ConditionExpression: 'attribute_not_exists(pk)',
              },
            },
          ],
        }),
      );

      return {
        status: 'created',
        reviewId: input.reviewId,
        outboxId: input.outboxId,
      };
    } catch (error) {
      if (isConditionalFailure(error)) {
        return {
          status: 'duplicate',
          reviewId: input.reviewId,
          outboxId: input.outboxId,
        };
      }
      throw error;
    }
  }

  async cancelPendingJobsForPullRequest(input: CancelPullRequestJobsInput): Promise<number> {
    const prGsiKey = buildPullRequestJobsGsiKey(
      input.installationId,
      input.repositoryId,
      input.pullNumber,
    );

    const queryResult = (await this.docClient.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: 'GSI1',
        KeyConditionExpression: 'gsi1pk = :gsi1pk',
        ExpressionAttributeValues: {
          ':gsi1pk': prGsiKey,
        },
      }),
    )) as { Items?: Array<{ pk?: string; sk?: string; status?: string }> | undefined };

    let cancelled = 0;
    for (const item of queryResult.Items ?? []) {
      if (!item.pk || !item.sk || item.status !== 'QUEUED') {
        continue;
      }

      try {
        await this.docClient.send(
          new UpdateCommand({
            TableName: this.tableName,
            Key: { pk: item.pk, sk: item.sk },
            UpdateExpression: 'SET #status = :cancelled, cancelReason = :reason, updatedAt = :now',
            ConditionExpression: '#status = :queued',
            ExpressionAttributeNames: {
              '#status': 'status',
            },
            ExpressionAttributeValues: {
              ':cancelled': 'CANCELLED',
              ':queued': 'QUEUED',
              ':reason': input.reason,
              ':now': input.updatedAt,
            },
          }),
        );
        cancelled += 1;
      } catch (error) {
        if (!isConditionalFailure(error)) {
          throw error;
        }
      }
    }

    return cancelled;
  }

  async markDispatched(outboxId: string, dispatchedAt: string): Promise<void> {
    await this.docClient.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { pk: outboxId, sk: 'OUTBOX' },
        UpdateExpression:
          'SET #status = :dispatched, dispatchedAt = :dispatchedAt REMOVE gsi1pk, gsi1sk',
        ExpressionAttributeNames: {
          '#status': 'status',
        },
        ExpressionAttributeValues: {
          ':dispatched': 'DISPATCHED',
          ':dispatchedAt': dispatchedAt,
        },
      }),
    );
  }

  async incrementAttempt(outboxId: string, attemptedAt: string): Promise<void> {
    await this.docClient.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { pk: outboxId, sk: 'OUTBOX' },
        UpdateExpression:
          'SET attemptCount = if_not_exists(attemptCount, :zero) + :one, lastAttemptAt = :now',
        ExpressionAttributeValues: {
          ':zero': 0,
          ':one': 1,
          ':now': attemptedAt,
        },
      }),
    );
  }

  async listPendingOutboxItems(
    createdBeforeIso: string,
    limit: number,
  ): Promise<PendingOutboxItem[]> {
    const result = (await this.docClient.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: 'GSI1',
        KeyConditionExpression: 'gsi1pk = :gsi1pk AND gsi1sk <= :cutoff',
        ExpressionAttributeValues: {
          ':gsi1pk': 'OUTBOX#PENDING',
          ':cutoff': `${createdBeforeIso}#\uffff`,
        },
        Limit: limit,
      }),
    )) as {
      Items?: Array<{
        outboxId?: string;
        createdAt?: string;
        attemptCount?: number;
        payload?: unknown;
      }>;
    };

    const items: PendingOutboxItem[] = [];
    for (const raw of result.Items ?? []) {
      const parsedMessage = ReviewQueueMessageSchema.safeParse(raw.payload);
      if (!parsedMessage.success || !raw.outboxId || !raw.createdAt) {
        continue;
      }
      items.push({
        outboxId: raw.outboxId,
        createdAt: raw.createdAt,
        attemptCount: typeof raw.attemptCount === 'number' ? raw.attemptCount : 0,
        message: parsedMessage.data,
      });
    }

    return items;
  }
}
