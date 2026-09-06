import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import {
  DynamoDBDocumentClient,
  GetCommand,
  PutCommand,
  QueryCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { JobRecord, NewJob, StatePatch } from './job-record.js';
import { assertTransition, type JobState } from './job-state.js';
import type { JobStore } from './job-store.js';
import { StateConflictError } from './job-store.js';

/**
 * Minimal surface of the DynamoDB document client we depend on, so tests can
 * inject a fake instead of the AWS SDK.
 */
export interface DynamoDBLike {
  send(
    command: PutCommand | GetCommand | QueryCommand | UpdateCommand,
  ): Promise<Record<string, unknown>>;
}

export function createDynamoDBClient(region: string): DynamoDBLike {
  const base = new DynamoDBClient({ region });
  return DynamoDBDocumentClient.from(base, {
    marshallOptions: { removeUndefinedValues: true },
  });
}

const UNIQUE_KEY_ERROR_NAME = 'ConditionalCheckFailedException';

/**
 * DynamoDB-backed JobStore.
 *
 * Table layout (see infrastructure/terraform/dynamodb.tf):
 * - PK `jobId`; GSI `jobKey-index` on `jobKey` for webhook idempotency.
 * - createJobIfAbsent uses a conditional put on jobKey.
 * - transitionState uses a conditional update on (jobId, state), so two
 *   concurrent workers cannot both move the same job out of QUEUED.
 */
export class DynamoDBJobStore implements JobStore {
  private readonly client: DynamoDBLike;
  private readonly tableName: string;
  private readonly jobKeyIndex: string;

  constructor(client: DynamoDBLike, tableName: string, jobKeyIndex = 'jobKey-index') {
    this.client = client;
    this.tableName = tableName;
    this.jobKeyIndex = jobKeyIndex;
  }

  async getJobByKey(jobKey: string): Promise<JobRecord | null> {
    // GSI lookups must use Query — GetItem only addresses the base table's
    // primary key and ignores IndexName entirely.
    const result = await this.client.send(
      new QueryCommand({
        TableName: this.tableName,
        IndexName: this.jobKeyIndex,
        KeyConditionExpression: '#jobKey = :jobKey',
        ExpressionAttributeNames: { '#jobKey': 'jobKey' },
        ExpressionAttributeValues: { ':jobKey': jobKey },
        Limit: 1,
      } as never),
    );
    const items = (result.Items ?? []) as JobRecord[];
    return items[0] ?? null;
  }

  async getJob(jobId: string): Promise<JobRecord | null> {
    const result = await this.client.send(
      new GetCommand({ TableName: this.tableName, Key: { jobId } as never } as never),
    );
    return (result.Item as JobRecord | undefined) ?? null;
  }

  async createJobIfAbsent(job: NewJob, now: string): Promise<{ job: JobRecord; created: boolean }> {
    const record: JobRecord = {
      ...job,
      state: 'RECEIVED',
      attemptCount: 0,
      createdAt: now,
      updatedAt: now,
    };

    try {
      await this.client.send(
        new PutCommand({
          TableName: this.tableName,
          Item: record,
          ConditionExpression: 'attribute_not_exists(jobKey)',
        } as never),
      );
    } catch (error) {
      if ((error as { name?: string }).name === UNIQUE_KEY_ERROR_NAME) {
        const existing = await this.getJobByKey(job.jobKey);
        if (existing) {
          return { job: existing, created: false };
        }
      }
      throw error;
    }

    return { job: record, created: true };
  }

  async transitionState(
    jobId: string,
    expectedState: JobState,
    to: JobState,
    now: string,
    patch?: StatePatch,
  ): Promise<JobRecord> {
    assertTransition(expectedState, to);

    const setExpressions = ['#state = :to', 'updatedAt = :now'];
    const expressionValues: Record<string, unknown> = {
      ':to': to,
      ':now': now,
      ':expected': expectedState,
    };
    const expressionNames: Record<string, string> = { '#state': 'state' };

    if (patch?.errorCode !== undefined) {
      setExpressions.push('errorCode = :errorCode');
      expressionValues[':errorCode'] = patch.errorCode;
    }
    if (patch?.attemptCount !== undefined) {
      setExpressions.push('attemptCount = :attemptCount');
      expressionValues[':attemptCount'] = patch.attemptCount;
    }
    if (patch?.startedAt !== undefined) {
      setExpressions.push('startedAt = :startedAt');
      expressionValues[':startedAt'] = patch.startedAt;
    }
    if (patch?.completedAt !== undefined) {
      setExpressions.push('completedAt = :completedAt');
      expressionValues[':completedAt'] = patch.completedAt;
    }

    try {
      const result = await this.client.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { jobId } as never,
          ConditionExpression: '#state = :expected',
          UpdateExpression: `SET ${setExpressions.join(', ')}`,
          ExpressionAttributeNames: expressionNames,
          ExpressionAttributeValues: expressionValues,
          ReturnValues: 'ALL_NEW',
        } as never),
      );
      return result.Attributes as JobRecord;
    } catch (error) {
      if ((error as { name?: string }).name === UNIQUE_KEY_ERROR_NAME) {
        throw new StateConflictError(jobId, expectedState);
      }
      throw error;
    }
  }
}
