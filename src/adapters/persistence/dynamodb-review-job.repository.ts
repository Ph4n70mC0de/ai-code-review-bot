import { GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type {
  OperatorReplayRepository,
  OperatorReplayResetInput,
} from '../../application/operations/ports.js';
import type {
  JobTransitionInput,
  ReclaimStaleJobInput,
  RecordReplayMetadataInput,
  ReviewJobRepository,
  TransitionResult,
} from '../../application/review-orchestrator/ports.js';
import type { InstallationStatus } from '../../domain/installation/types.js';
import {
  buildInstallationItemsGsiKey,
  buildInstallationKey,
  buildPublicationKey,
  buildRepositoryInstallationKey,
  extractInstallationIdFromReviewId,
} from '../../domain/review/idempotency.js';
import { assertValidJobTransition } from '../../domain/review/state-machine.js';
import type {
  PublicationOutcome,
  PublicationRecord,
  ReviewJobRecord,
  ReviewJobState,
} from '../../domain/review/types.js';
import type { DynamoDocumentClientLike } from './dynamodb-webhook.repository.js';

export interface DynamoDbReviewJobRepositoryOptions {
  readonly docClient: DynamoDocumentClientLike;
  readonly tableName: string;
}

function isConditionalCheckFailed(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  return (error as { name?: unknown }).name === 'ConditionalCheckFailedException';
}

function mapJobItem(item: Record<string, unknown>): ReviewJobRecord | null {
  if (
    typeof item['reviewId'] !== 'string' ||
    typeof item['deliveryId'] !== 'string' ||
    typeof item['correlationId'] !== 'string' ||
    typeof item['installationId'] !== 'number' ||
    typeof item['repositoryId'] !== 'number' ||
    typeof item['repositoryFullName'] !== 'string' ||
    typeof item['pullNumber'] !== 'number' ||
    typeof item['headSha'] !== 'string' ||
    typeof item['baseSha'] !== 'string' ||
    typeof item['reviewProfileVersion'] !== 'string' ||
    typeof item['status'] !== 'string' ||
    typeof item['attemptCount'] !== 'number' ||
    typeof item['createdAt'] !== 'string' ||
    typeof item['updatedAt'] !== 'string'
  ) {
    return null;
  }

  return {
    reviewId: item['reviewId'],
    deliveryId: item['deliveryId'],
    correlationId: item['correlationId'],
    installationId: item['installationId'],
    repositoryId: item['repositoryId'],
    repositoryFullName: item['repositoryFullName'],
    pullNumber: item['pullNumber'],
    headSha: item['headSha'],
    baseSha: item['baseSha'],
    reviewProfileVersion: item['reviewProfileVersion'],
    status: item['status'] as ReviewJobState,
    attemptCount: item['attemptCount'],
    createdAt: item['createdAt'],
    updatedAt: item['updatedAt'],
    ...(typeof item['lastErrorCode'] === 'string' ? { lastErrorCode: item['lastErrorCode'] } : {}),
    ...(typeof item['supersededBySha'] === 'string'
      ? { supersededBySha: item['supersededBySha'] }
      : {}),
    ...(typeof item['checkRunId'] === 'number' ? { checkRunId: item['checkRunId'] } : {}),
  };
}

/**
 * DynamoDB persistence adapter for ReviewJob state transitions, publication idempotency,
 * and operator replay metadata.
 */
export class DynamoDbReviewJobRepository implements ReviewJobRepository, OperatorReplayRepository {
  private readonly docClient: DynamoDocumentClientLike;
  private readonly tableName: string;

  constructor(options: DynamoDbReviewJobRepositoryOptions) {
    this.docClient = options.docClient;
    this.tableName = options.tableName;
  }

  async getById(reviewId: string): Promise<ReviewJobRecord | null> {
    const result = (await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: reviewId, sk: 'JOB' },
      }),
    )) as { Item?: Record<string, unknown> | undefined };

    if (!result.Item) {
      return null;
    }

    return mapJobItem(result.Item);
  }

  async getInstallationStatus(installationId: number): Promise<InstallationStatus | null> {
    const result = (await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: buildInstallationKey(installationId), sk: 'METADATA' },
      }),
    )) as { Item?: { status?: InstallationStatus | undefined } | undefined };

    return result.Item?.status ?? null;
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

  async transition(input: JobTransitionInput): Promise<TransitionResult> {
    assertValidJobTransition(input.from, input.to);

    const setClauses = ['#status = :to', 'updatedAt = :updatedAt'];
    const exprNames: Record<string, string> = { '#status': 'status' };
    const exprValues: Record<string, unknown> = {
      ':expectedFrom': input.from,
      ':to': input.to,
      ':updatedAt': input.updatedAt,
    };
    const conditionClauses = ['#status = :expectedFrom'];

    if (input.installationId !== undefined) {
      conditionClauses.push('installationId = :installationId');
      exprValues[':installationId'] = input.installationId;
    }

    if (input.incrementAttempt) {
      setClauses.push('attemptCount = if_not_exists(attemptCount, :zero) + :one');
      exprValues[':zero'] = 0;
      exprValues[':one'] = 1;
    }

    if (input.lastErrorCode !== undefined) {
      setClauses.push('lastErrorCode = :lastErrorCode');
      exprValues[':lastErrorCode'] = input.lastErrorCode;
    }

    if (input.supersededBySha !== undefined) {
      setClauses.push('supersededBySha = :supersededBySha');
      exprValues[':supersededBySha'] = input.supersededBySha;
    }

    if (input.checkRunId !== undefined) {
      setClauses.push('checkRunId = :checkRunId');
      exprValues[':checkRunId'] = input.checkRunId;
    }

    try {
      const result = (await this.docClient.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk: input.reviewId, sk: 'JOB' },
          UpdateExpression: `SET ${setClauses.join(', ')}`,
          ConditionExpression: conditionClauses.join(' AND '),
          ExpressionAttributeNames: exprNames,
          ExpressionAttributeValues: exprValues,
          ReturnValues: 'ALL_NEW',
        }),
      )) as { Attributes?: Record<string, unknown> | undefined };

      const updated = result.Attributes ? mapJobItem(result.Attributes) : null;
      if (!updated) {
        return { applied: false, reason: 'conflict' };
      }
      return { applied: true, job: updated };
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        return { applied: false, reason: 'conflict' };
      }
      throw error;
    }
  }

  async reclaimStaleJob(input: ReclaimStaleJobInput): Promise<TransitionResult> {
    const conditionClauses = ['#status = :expectedFrom', 'updatedAt <= :staleBefore'];
    const exprValues: Record<string, unknown> = {
      ':expectedFrom': input.from,
      ':staleBefore': input.staleBeforeIso,
      ':fetching': 'FETCHING_CONTEXT',
      ':updatedAt': input.updatedAt,
      ':zero': 0,
      ':one': 1,
    };

    if (input.installationId !== undefined) {
      conditionClauses.push('installationId = :installationId');
      exprValues[':installationId'] = input.installationId;
    }

    try {
      const result = (await this.docClient.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk: input.reviewId, sk: 'JOB' },
          UpdateExpression:
            'SET #status = :fetching, updatedAt = :updatedAt, attemptCount = if_not_exists(attemptCount, :zero) + :one',
          ConditionExpression: conditionClauses.join(' AND '),
          ExpressionAttributeNames: { '#status': 'status' },
          ExpressionAttributeValues: exprValues,
          ReturnValues: 'ALL_NEW',
        }),
      )) as { Attributes?: Record<string, unknown> | undefined };

      const updated = result.Attributes ? mapJobItem(result.Attributes) : null;
      if (!updated) {
        return { applied: false, reason: 'conflict' };
      }
      return { applied: true, job: updated };
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        return { applied: false, reason: 'conflict' };
      }
      throw error;
    }
  }

  async recordCheckRunId(reviewId: string, checkRunId: number, updatedAt: string): Promise<void> {
    await this.docClient.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { pk: reviewId, sk: 'JOB' },
        UpdateExpression: 'SET checkRunId = :checkRunId, updatedAt = :updatedAt',
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: {
          ':checkRunId': checkRunId,
          ':updatedAt': updatedAt,
        },
      }),
    );
  }

  async getPublication(
    reviewId: string,
    publicationVersion: string,
  ): Promise<PublicationRecord | null> {
    const key = buildPublicationKey(reviewId, publicationVersion);
    const result = (await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: { pk: key, sk: 'PUBLICATION' },
      }),
    )) as { Item?: Record<string, unknown> | undefined };

    const item = result.Item;
    if (
      !item ||
      typeof item['reviewId'] !== 'string' ||
      typeof item['publicationVersion'] !== 'string' ||
      typeof item['headSha'] !== 'string' ||
      typeof item['outcome'] !== 'string' ||
      typeof item['publishedAt'] !== 'string'
    ) {
      return null;
    }

    return {
      reviewId: item['reviewId'],
      publicationVersion: item['publicationVersion'],
      headSha: item['headSha'],
      outcome: item['outcome'] as PublicationOutcome,
      publishedAt: item['publishedAt'],
      ...(typeof item['checkRunId'] === 'number' ? { checkRunId: item['checkRunId'] } : {}),
      ...(typeof item['githubReviewId'] === 'number'
        ? { githubReviewId: item['githubReviewId'] }
        : {}),
    };
  }

  async recordPublicationIfAbsent(
    record: PublicationRecord,
  ): Promise<'recorded' | 'already_published'> {
    const key = buildPublicationKey(record.reviewId, record.publicationVersion);
    const installationId = extractInstallationIdFromReviewId(record.reviewId);

    try {
      await this.docClient.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            pk: key,
            sk: 'PUBLICATION',
            entityType: 'PUBLICATION',
            reviewId: record.reviewId,
            publicationVersion: record.publicationVersion,
            headSha: record.headSha,
            outcome: record.outcome,
            publishedAt: record.publishedAt,
            ...(installationId !== null
              ? {
                  gsi2pk: buildInstallationItemsGsiKey(installationId),
                  gsi2sk: `PUBLICATION#${key}`,
                }
              : {}),
            ...(record.checkRunId !== undefined ? { checkRunId: record.checkRunId } : {}),
            ...(record.githubReviewId !== undefined
              ? { githubReviewId: record.githubReviewId }
              : {}),
          },
          ConditionExpression: 'attribute_not_exists(pk)',
        }),
      );
      return 'recorded';
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        return 'already_published';
      }
      throw error;
    }
  }

  async recordReplayMetadata(input: RecordReplayMetadataInput): Promise<void> {
    await this.docClient.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { pk: input.reviewId, sk: 'JOB' },
        UpdateExpression: 'SET replayMetadata = :replay, updatedAt = :now',
        ExpressionAttributeValues: {
          ':replay': {
            replayedBy: input.replayedBy,
            reason: input.reason,
            replayedAt: input.replayedAt,
          },
          ':now': input.replayedAt,
        },
      }),
    );
  }

  async resetForOperatorReplay(input: OperatorReplayResetInput): Promise<TransitionResult> {
    try {
      const conditionParts = ['#status IN (:s0, :s1, :s2, :s3, :s4, :s5, :s6, :s7)'];
      const expressionAttributeValues: Record<string, unknown> = {
        ':queued': 'QUEUED',
        ':zero': 0,
        ':s0': 'QUEUED',
        ':s1': 'FAILED_RETRYABLE',
        ':s2': 'FAILED_PERMANENT',
        ':s3': 'PARTIAL',
        ':s4': 'FETCHING_CONTEXT',
        ':s5': 'ANALYZING',
        ':s6': 'VALIDATING',
        ':s7': 'PUBLISHING',
        ':replay': {
          replayedBy: input.replayedBy,
          reason: input.reason,
          replayedAt: input.replayedAt,
        },
        ':now': input.replayedAt,
      };
      if (input.installationId !== undefined) {
        conditionParts.push('installationId = :installationId');
        expressionAttributeValues[':installationId'] = input.installationId;
      }

      const result = (await this.docClient.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk: input.reviewId, sk: 'JOB' },
          UpdateExpression:
            'SET #status = :queued, attemptCount = :zero, replayMetadata = :replay, updatedAt = :now REMOVE lastErrorCode',
          ConditionExpression: conditionParts.join(' AND '),
          ExpressionAttributeNames: {
            '#status': 'status',
          },
          ExpressionAttributeValues: expressionAttributeValues,
          ReturnValues: 'ALL_NEW',
        }),
      )) as { Attributes?: Record<string, unknown> | undefined };

      const updated = result.Attributes ? mapJobItem(result.Attributes) : null;
      if (!updated) {
        return { applied: false, reason: 'conflict' };
      }
      return { applied: true, job: updated };
    } catch (error) {
      if (isConditionalCheckFailed(error)) {
        return { applied: false, reason: 'conflict' };
      }
      throw error;
    }
  }
}
