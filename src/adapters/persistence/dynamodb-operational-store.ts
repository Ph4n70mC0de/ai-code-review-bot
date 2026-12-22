import { BatchGetCommand, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import type { BudgetTrackerPort } from '../../application/review-orchestrator/ai-review.service.js';
import type { ReviewUsageMetrics } from '../../application/review-orchestrator/review-provider.port.js';
import type { FairnessLimiterPort } from '../../application/review-orchestrator/review-worker.service.js';
import type { FairnessDecision } from '../../domain/policies/operational-controls.js';
import {
  type RepositoryConfig,
  type RepositoryConfigProvider,
  RepositoryConfigSchema,
} from '../../domain/policies/repository-config.js';
import { buildInstallationItemsGsiKey } from '../../domain/review/idempotency.js';
import type { DynamoDocumentClientLike } from './dynamodb-webhook.repository.js';

const ONE_HOUR_SECONDS = 3_600;
const DAY_SECONDS = 86_400;
const MICRO_USD_SCALE = 1_000_000;

export interface RecordReviewUsageInput {
  readonly reviewId: string;
  readonly installationId: number;
  readonly repositoryId: number;
  readonly usage: ReviewUsageMetrics;
  readonly recordedAt: string;
}

export interface ReviewUsageRecorder {
  recordReviewUsage(input: RecordReviewUsageInput): Promise<void>;
}

export interface DynamoDbOperationalStoreOptions {
  readonly docClient: DynamoDocumentClientLike;
  readonly tableName: string;
  readonly maxReviewsPerInstallationPerHour: number;
  readonly maxWeeklyBudgetUsd: number;
}

function formatUtcHourBucket(epochMs: number): string {
  const iso = new Date(epochMs).toISOString(); // YYYY-MM-DDTHH:...
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}`;
}

function formatUtcDayBucket(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10); // YYYY-MM-DD
}

/**
 * Distributed DynamoDB-backed operational store providing:
 * - Per-repository configuration (FR-016)
 * - Atomic hourly per-installation fairness limiter (Section 19.1)
 * - Rolling 7-day global spend budget tracker shared across all Lambda containers (Section 19.3)
 * - Per-review usage & cost ledger records (Section 11.1, 19.2)
 */
export class DynamoDbOperationalStore
  implements RepositoryConfigProvider, FairnessLimiterPort, BudgetTrackerPort, ReviewUsageRecorder
{
  private readonly docClient: DynamoDocumentClientLike;
  private readonly tableName: string;
  private readonly maxPerHour: number;
  private readonly maxWeeklyBudgetUsd: number;

  constructor(options: DynamoDbOperationalStoreOptions) {
    this.docClient = options.docClient;
    this.tableName = options.tableName;
    this.maxPerHour = Math.max(1, options.maxReviewsPerInstallationPerHour);
    this.maxWeeklyBudgetUsd = Math.max(0, options.maxWeeklyBudgetUsd);
  }

  async getRepositoryConfig(
    installationId: number,
    repositoryId: number,
  ): Promise<RepositoryConfig | null> {
    const result = (await this.docClient.send(
      new GetCommand({
        TableName: this.tableName,
        Key: {
          pk: `repo-config#${String(installationId)}#${String(repositoryId)}`,
          sk: 'CONFIG',
        },
      }),
    )) as { Item?: { config?: unknown } | undefined };

    if (!result.Item?.config) {
      return null;
    }

    const parsed = RepositoryConfigSchema.safeParse(result.Item.config);
    return parsed.success ? parsed.data : null;
  }

  async checkAndRecord(
    installationId: number,
    nowMs: number = Date.now(),
  ): Promise<FairnessDecision> {
    const bucket = formatUtcHourBucket(nowMs);
    const pk = `fairness#${String(installationId)}#${bucket}`;
    const ttl = Math.floor(nowMs / 1000) + ONE_HOUR_SECONDS * 2;

    const result = (await this.docClient.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { pk, sk: 'COUNTER' },
        UpdateExpression:
          'SET entityType = if_not_exists(entityType, :et), #ttl = if_not_exists(#ttl, :ttl) ADD #count :one',
        ExpressionAttributeNames: {
          '#ttl': 'ttl',
          '#count': 'count',
        },
        ExpressionAttributeValues: {
          ':et': 'FAIRNESS_COUNTER',
          ':ttl': ttl,
          ':one': 1,
        },
        ReturnValues: 'ALL_NEW',
      }),
    )) as { Attributes?: { count?: number } | undefined };

    const count = typeof result.Attributes?.count === 'number' ? result.Attributes.count : 1;
    if (count > this.maxPerHour) {
      const nextHourMs =
        (Math.floor(nowMs / (ONE_HOUR_SECONDS * 1000)) + 1) * ONE_HOUR_SECONDS * 1000;
      const retryAfterSeconds = Math.max(1, Math.ceil((nextHourMs - nowMs) / 1000));
      return {
        allowed: false,
        retryAfterSeconds,
      };
    }

    return {
      allowed: true,
      remaining: Math.max(0, this.maxPerHour - count),
    };
  }

  async recordCost(costUsd: number, nowMs: number = Date.now()): Promise<void> {
    if (!Number.isFinite(costUsd) || costUsd <= 0) {
      return;
    }

    const day = formatUtcDayBucket(nowMs);
    const deltaMicroUsd = Math.max(1, Math.round(costUsd * MICRO_USD_SCALE));
    const ttl = Math.floor(nowMs / 1000) + 14 * DAY_SECONDS;

    await this.docClient.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: { pk: 'budget#global', sk: `DAY#${day}` },
        UpdateExpression:
          'SET entityType = if_not_exists(entityType, :et), #ttl = if_not_exists(#ttl, :ttl) ADD spendMicroUsd :delta',
        ExpressionAttributeNames: {
          '#ttl': 'ttl',
        },
        ExpressionAttributeValues: {
          ':et': 'COST_BUDGET_BUCKET',
          ':ttl': ttl,
          ':delta': deltaMicroUsd,
        },
      }),
    );
  }

  async getRollingSpendUsd(nowMs: number = Date.now()): Promise<number> {
    const keys = [];
    for (let i = 0; i < 7; i += 1) {
      const day = formatUtcDayBucket(nowMs - i * DAY_SECONDS * 1000);
      keys.push({ pk: 'budget#global', sk: `DAY#${day}` });
    }

    const result = (await this.docClient.send(
      new BatchGetCommand({
        RequestItems: {
          [this.tableName]: { Keys: keys },
        },
      }),
    )) as {
      Responses?: Record<string, Array<{ spendMicroUsd?: number }>> | undefined;
    };

    const rows = result.Responses?.[this.tableName] ?? [];
    let totalMicroUsd = 0;
    for (const row of rows) {
      if (typeof row.spendMicroUsd === 'number' && Number.isFinite(row.spendMicroUsd)) {
        totalMicroUsd += row.spendMicroUsd;
      }
    }

    return Number((totalMicroUsd / MICRO_USD_SCALE).toFixed(8));
  }

  async isBudgetExceeded(nowMs: number = Date.now()): Promise<boolean> {
    return (await this.getRollingSpendUsd(nowMs)) >= this.maxWeeklyBudgetUsd;
  }

  async recordReviewUsage(input: RecordReviewUsageInput): Promise<void> {
    const recordedMs = Date.parse(input.recordedAt);
    const ttl =
      (Number.isFinite(recordedMs)
        ? Math.floor(recordedMs / 1000)
        : Math.floor(Date.now() / 1000)) +
      90 * DAY_SECONDS;

    await this.docClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          pk: input.reviewId,
          sk: 'USAGE',
          entityType: 'REVIEW_USAGE',
          reviewId: input.reviewId,
          installationId: input.installationId,
          repositoryId: input.repositoryId,
          provider: input.usage.provider,
          model: input.usage.model,
          promptVersion: input.usage.promptVersion,
          inputTokens: input.usage.inputTokens,
          outputTokens: input.usage.outputTokens,
          totalTokens: input.usage.totalTokens,
          estimatedCostUsd: input.usage.estimatedCostUsd,
          durationMs: input.usage.durationMs,
          repairAttempts: input.usage.repairAttempts,
          recordedAt: input.recordedAt,
          ttl,
          gsi2pk: buildInstallationItemsGsiKey(input.installationId),
          gsi2sk: `USAGE#${input.reviewId}`,
        },
      }),
    );
  }
}
