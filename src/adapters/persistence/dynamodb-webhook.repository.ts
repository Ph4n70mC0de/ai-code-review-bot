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

  async hasDelivery(deliveryId: string): Promise<boolean> {
    const result = (await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: buildDeliveryKey(deliveryId), sk: 'DELIVERY' },
      }),
    )) as { Item?: Record<string, unknown> | undefined };

    return result.Item !== undefined;
  }

  async isRepositoryEnabled(installationId: number, repositoryId: number): Promise<boolean> {
    const result = (await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: buildRepositoryInstallationKey(installationId, repositoryId), sk: 'METADATA' },
      }),
    )) as { Item?: { enabled?: boolean | undefined } | undefined };

    if (!result.Item || typeof result.Item.enabled !== 'boolean') {
      return true;
    }
    return result.Item.enabled;
  }

  async isRepositoryConfigEnabled(installationId: number, repositoryId: number): Promise<boolean> {
    const result = (await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: {
          pk: `repo-config#${String(installationId)}#${String(repositoryId)}`,
          sk: 'CONFIG',
        },
      }),
    )) as { Item?: { config?: { enabled?: boolean | undefined } | undefined } | undefined };

    if (typeof result.Item?.config?.enabled === 'boolean') {
      return result.Item.config.enabled;
    }
    return true;
  }

  async getJobStatus(reviewId: string): Promise<string | null> {
    const result = (await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: reviewId, sk: 'JOB' },
      }),
    )) as { Item?: { status?: string | undefined } | undefined };

    return result.Item?.status ?? null;
  }

  async findLatestJobByHeadSha(
    installationId: number,
    repositoryId: number,
    headSha: string,
  ): Promise<{ readonly pullNumber: number; readonly baseSha: string } | null> {
    const gsi2pk = buildInstallationItemsGsiKey(installationId);
    let lastKey: Record<string, unknown> | undefined;

    do {
      const result = (await this.docClient.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: 'GSI2',
          KeyConditionExpression: 'gsi2pk = :gsi2pk AND begins_with(gsi2sk, :prefix)',
          FilterExpression: 'repositoryId = :repoId AND headSha = :headSha',
          ExpressionAttributeValues: {
            ':gsi2pk': gsi2pk,
            ':prefix': 'JOB#',
            ':repoId': repositoryId,
            ':headSha': headSha,
          },
          ...(lastKey !== undefined ? { ExclusiveStartKey: lastKey } : {}),
        }),
      )) as {
        Items?: Array<{ pullNumber?: number; baseSha?: string }>;
        LastEvaluatedKey?: Record<string, unknown>;
      };

      const match = (result.Items ?? []).find(
        (item) => typeof item.pullNumber === 'number' && typeof item.baseSha === 'string',
      );
      if (match && typeof match.pullNumber === 'number' && typeof match.baseSha === 'string') {
        return { pullNumber: match.pullNumber, baseSha: match.baseSha };
      }

      lastKey = result.LastEvaluatedKey;
    } while (lastKey !== undefined);

    return null;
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
        ConditionExpression: 'attribute_not_exists(updatedAt) OR updatedAt <= :updatedAt',
        ExpressionAttributeValues: {
          ':updatedAt': record.updatedAt,
        },
      }),
    );
  }

  async recordDeliveryAndUpsertInstallation(
    input: RecordDeliveryOnlyInput & {
      readonly installation: InstallationRecord;
      readonly initialRepositories?: readonly {
        readonly repositoryId: number;
        readonly fullName: string;
      }[];
      readonly deletedTtlEpochSeconds?: number | undefined;
    },
  ): Promise<'recorded' | 'duplicate'> {
    const deliveryKey = buildDeliveryKey(input.deliveryId);
    const installKey = buildInstallationKey(input.installation.installationId);
    const transactItems: object[] = [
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
            receivedAt: input.receivedAt,
            ttl: input.ttlEpochSeconds,
          },
          ConditionExpression: 'attribute_not_exists(pk)',
        },
      },
      {
        Put: {
          TableName: this.tableName,
          Item: {
            pk: installKey,
            sk: 'METADATA',
            entityType: 'INSTALLATION',
            installationId: input.installation.installationId,
            accountId: input.installation.accountId,
            accountLogin: input.installation.accountLogin,
            status: input.installation.status,
            updatedAt: input.installation.updatedAt,
            ...(input.deletedTtlEpochSeconds !== undefined
              ? { ttl: input.deletedTtlEpochSeconds }
              : {}),
          },
          ConditionExpression: 'attribute_not_exists(updatedAt) OR updatedAt <= :updatedAt',
          ExpressionAttributeValues: {
            ':updatedAt': input.installation.updatedAt,
          },
        },
      },
    ];

    // Deduplicate and persist initialRepositories BEFORE committing DELIVERY so a transient failure
    // on repo #N allows GitHub redelivery to complete instead of hitting 200 duplicate.
    if (input.initialRepositories && input.initialRepositories.length > 0) {
      if (await this.hasDelivery(input.deliveryId)) {
        return 'duplicate';
      }
      await this.updateInstallationRepositories({
        installationId: input.installation.installationId,
        added: input.initialRepositories,
        removed: [],
        updatedAt: input.installation.updatedAt,
      });
    }

    try {
      await this.docClient.send(
        new TransactWriteCommand({
          TransactItems: transactItems,
        }),
      );
    } catch (error) {
      if (isConditionalFailure(error)) {
        return 'duplicate';
      }
      throw error;
    }

    return 'recorded';
  }

  async updateInstallationRepositories(input: UpdateInstallationRepositoriesInput): Promise<void> {
    const gsi2pk = buildInstallationItemsGsiKey(input.installationId);
    for (const repo of input.added) {
      const pk = buildRepositoryInstallationKey(input.installationId, repo.repositoryId);
      try {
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
            ConditionExpression: 'attribute_not_exists(updatedAt) OR updatedAt <= :updatedAt',
            ExpressionAttributeValues: {
              ':updatedAt': input.updatedAt,
            },
          }),
        );
      } catch (error) {
        if (!isConditionalFailure(error)) {
          throw error;
        }
      }
    }

    for (const repo of input.removed) {
      const pk = buildRepositoryInstallationKey(input.installationId, repo.repositoryId);
      try {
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
            ConditionExpression: 'attribute_not_exists(updatedAt) OR updatedAt <= :updatedAt',
            ExpressionAttributeValues: {
              ':updatedAt': input.updatedAt,
            },
          }),
        );
      } catch (error) {
        if (!isConditionalFailure(error)) {
          throw error;
        }
      }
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
      ...(input.checkRunId !== undefined ? { checkRunId: input.checkRunId } : {}),
      ...(input.publicationVersion !== undefined
        ? { publicationVersion: input.publicationVersion }
        : {}),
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
                  ...(input.checkRunId !== undefined ? { checkRunId: input.checkRunId } : {}),
                  ...(input.publicationVersion !== undefined
                    ? { publicationVersion: input.publicationVersion }
                    : {}),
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

    let cancelled = 0;
    let lastKey: Record<string, unknown> | undefined;

    do {
      const queryResult = (await this.docClient.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: 'GSI1',
          KeyConditionExpression: 'gsi1pk = :gsi1pk',
          ExpressionAttributeValues: {
            ':gsi1pk': prGsiKey,
          },
          ...(lastKey !== undefined ? { ExclusiveStartKey: lastKey } : {}),
        }),
      )) as {
        Items?: Array<{ pk?: string; sk?: string; status?: string }> | undefined;
        LastEvaluatedKey?: Record<string, unknown> | undefined;
      };

      for (const item of queryResult.Items ?? []) {
        if (
          !item.pk ||
          !item.sk ||
          (item.status !== 'QUEUED' && item.status !== 'FAILED_RETRYABLE')
        ) {
          continue;
        }

        try {
          await this.docClient.send(
            new UpdateCommand({
              TableName: this.tableName,
              Key: { pk: item.pk, sk: item.sk },
              UpdateExpression:
                'SET #status = :cancelled, cancelReason = :reason, updatedAt = :now',
              ConditionExpression: '#status IN (:queued, :retryable)',
              ExpressionAttributeNames: {
                '#status': 'status',
              },
              ExpressionAttributeValues: {
                ':cancelled': 'CANCELLED',
                ':queued': 'QUEUED',
                ':retryable': 'FAILED_RETRYABLE',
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

      lastKey = queryResult.LastEvaluatedKey;
    } while (lastKey !== undefined);

    return cancelled;
  }

  async cancelPendingJobsForRepository(input: {
    readonly installationId: number;
    readonly repositoryId: number;
    readonly reason: string;
    readonly updatedAt: string;
  }): Promise<number> {
    const gsi2pk = buildInstallationItemsGsiKey(input.installationId);
    let cancelled = 0;
    let lastKey: Record<string, unknown> | undefined;

    do {
      const result = (await this.docClient.send(
        new QueryCommand({
          TableName: this.tableName,
          IndexName: 'GSI2',
          KeyConditionExpression: 'gsi2pk = :gsi2pk AND begins_with(gsi2sk, :prefix)',
          FilterExpression: 'repositoryId = :repoId',
          ExpressionAttributeValues: {
            ':gsi2pk': gsi2pk,
            ':prefix': 'JOB#',
            ':repoId': input.repositoryId,
          },
          ...(lastKey !== undefined ? { ExclusiveStartKey: lastKey } : {}),
        }),
      )) as {
        Items?: Array<{ pk?: string; sk?: string; status?: string }> | undefined;
        LastEvaluatedKey?: Record<string, unknown> | undefined;
      };

      for (const item of result.Items ?? []) {
        if (
          !item.pk ||
          !item.sk ||
          (item.status !== 'QUEUED' && item.status !== 'FAILED_RETRYABLE')
        ) {
          continue;
        }

        try {
          await this.docClient.send(
            new UpdateCommand({
              TableName: this.tableName,
              Key: { pk: item.pk, sk: item.sk },
              UpdateExpression:
                'SET #status = :cancelled, cancelReason = :reason, updatedAt = :now',
              ConditionExpression: '#status IN (:queued, :retryable)',
              ExpressionAttributeNames: { '#status': 'status' },
              ExpressionAttributeValues: {
                ':cancelled': 'CANCELLED',
                ':queued': 'QUEUED',
                ':retryable': 'FAILED_RETRYABLE',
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

      lastKey = result.LastEvaluatedKey;
    } while (lastKey !== undefined);

    return cancelled;
  }

  async markDispatched(
    outboxId: string,
    dispatchedAt: string,
    ttlEpochSeconds?: number,
  ): Promise<void> {
    const resolvedTtl = ttlEpochSeconds ?? Math.floor(Date.parse(dispatchedAt) / 1000) + 7 * 86_400;
    try {
      await this.docClient.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk: outboxId, sk: 'OUTBOX' },
          UpdateExpression:
            'SET #status = :dispatched, dispatchedAt = :dispatchedAt, #ttl = :ttl REMOVE gsi1pk, gsi1sk',
          ConditionExpression: 'attribute_exists(pk)',
          ExpressionAttributeNames: {
            '#status': 'status',
            '#ttl': 'ttl',
          },
          ExpressionAttributeValues: {
            ':dispatched': 'DISPATCHED',
            ':dispatchedAt': dispatchedAt,
            ':ttl': resolvedTtl,
          },
        }),
      );
    } catch (error) {
      // Ignore if item was deleted concurrently by uninstall cleanup.
      if (!isConditionalFailure(error)) {
        throw error;
      }
    }
  }

  async incrementAttempt(outboxId: string, attemptedAt: string): Promise<void> {
    try {
      await this.docClient.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk: outboxId, sk: 'OUTBOX' },
          UpdateExpression:
            'SET attemptCount = if_not_exists(attemptCount, :zero) + :one, lastAttemptAt = :now',
          ConditionExpression: 'attribute_exists(pk)',
          ExpressionAttributeValues: {
            ':zero': 0,
            ':one': 1,
            ':now': attemptedAt,
          },
        }),
      );
    } catch (error) {
      if (!isConditionalFailure(error)) {
        throw error;
      }
    }
  }

  async markDeadLettered(outboxId: string, failedAt: string, reason: string): Promise<void> {
    const ttl = Math.floor(Date.parse(failedAt) / 1000) + 14 * 86_400;
    try {
      await this.docClient.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk: outboxId, sk: 'OUTBOX' },
          UpdateExpression:
            'SET #status = :deadLettered, deadLetterReason = :reason, deadLetteredAt = :now, #ttl = :ttl REMOVE gsi1pk, gsi1sk',
          ConditionExpression: 'attribute_exists(pk)',
          ExpressionAttributeNames: {
            '#status': 'status',
            '#ttl': 'ttl',
          },
          ExpressionAttributeValues: {
            ':deadLettered': 'DEAD_LETTERED',
            ':reason': reason,
            ':now': failedAt,
            ':ttl': ttl,
          },
        }),
      );
    } catch (error) {
      if (!isConditionalFailure(error)) {
        throw error;
      }
    }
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
        if (raw.outboxId) {
          await this.markDeadLettered(
            raw.outboxId,
            new Date().toISOString(),
            'malformed_outbox_payload',
          );
        }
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
