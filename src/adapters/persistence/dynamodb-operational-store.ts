import {
  BatchGetCommand,
  DeleteCommand,
  GetCommand,
  PutCommand,
  UpdateCommand,
} from '@aws-sdk/lib-dynamodb';
import type { BudgetTrackerPort } from '../../application/review-orchestrator/ai-review.service.js';
import type { ReviewUsageMetrics } from '../../application/review-orchestrator/review-provider.port.js';
import type { FairnessLimiterPort } from '../../application/review-orchestrator/review-worker.service.js';
import type { FairnessDecision } from '../../domain/policies/operational-controls.js';
import type { EnrichedFinding } from '../../domain/policies/publication-policy.js';
import {
  type RepositoryConfig,
  type RepositoryConfigProvider,
  RepositoryConfigSchema,
} from '../../domain/policies/repository-config.js';
import {
  buildFindingSortKey,
  buildInstallationItemsGsiKey,
} from '../../domain/review/idempotency.js';
import type { DynamoDocumentClientLike } from './dynamodb-webhook.repository.js';

const ONE_HOUR_SECONDS = 3_600;
const DAY_SECONDS = 86_400;
const MICRO_USD_SCALE = 1_000_000;
const DEFAULT_MAX_INSTALLATION_WEEKLY_BUDGET_USD = 25;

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

export interface RecordReviewFindingsInput {
  readonly reviewId: string;
  readonly installationId: number;
  readonly repositoryId: number;
  readonly findings: readonly EnrichedFinding[];
  readonly recordedAt: string;
}

export type FindingFeedbackLabel = 'valid' | 'false_positive' | 'noisy' | 'helpful';

export interface RecordFindingFeedbackInput {
  readonly reviewId: string;
  readonly findingId: string;
  readonly label: FindingFeedbackLabel;
  readonly recordedBy: string;
  readonly recordedAt: string;
  readonly note?: string | undefined;
}

export interface ReviewFindingsRecorder {
  recordReviewFindings(input: RecordReviewFindingsInput): Promise<void>;
}

export interface UniquePrTracker {
  recordUniquePrReviewedIfAbsent(input: {
    readonly installationId: number;
    readonly repositoryId: number;
    readonly pullNumber: number;
    readonly recordedAtMs: number;
  }): Promise<boolean>;
}

export interface DynamoDbOperationalStoreOptions {
  readonly docClient: DynamoDocumentClientLike;
  readonly tableName: string;
  readonly maxReviewsPerInstallationPerHour: number;
  readonly maxWeeklyBudgetUsd: number;
  readonly maxInstallationWeeklyBudgetUsd?: number | undefined;
}

function formatUtcHourBucket(epochMs: number): string {
  const iso = new Date(epochMs).toISOString(); // YYYY-MM-DDTHH:...
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}${iso.slice(11, 13)}`;
}

function formatUtcDayBucket(epochMs: number): string {
  return new Date(epochMs).toISOString().slice(0, 10); // YYYY-MM-DD
}

function isConditionalCheckFailed(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as { name?: unknown }).name === 'ConditionalCheckFailedException'
  );
}

/**
 * Distributed DynamoDB-backed operational store providing:
 * - Per-repository configuration (FR-016)
 * - Atomic hourly per-installation fairness limiter (Section 19.1)
 * - Rolling 7-day global spend budget tracker shared across all Lambda containers (Section 19.3)
 * - Per-review usage & cost ledger records (Section 11.1, 19.2)
 * - Weekly unique-PR deduplication counter (Section 19.4)
 */
export class DynamoDbOperationalStore
  implements
    RepositoryConfigProvider,
    FairnessLimiterPort,
    BudgetTrackerPort,
    ReviewUsageRecorder,
    ReviewFindingsRecorder,
    UniquePrTracker
{
  private readonly docClient: DynamoDocumentClientLike;
  private readonly tableName: string;
  private readonly maxPerHour: number;
  private readonly maxWeeklyBudgetUsd: number;
  private readonly maxInstallationWeeklyBudgetUsd: number;

  constructor(options: DynamoDbOperationalStoreOptions) {
    this.docClient = options.docClient;
    this.tableName = options.tableName;
    this.maxPerHour = Math.max(1, options.maxReviewsPerInstallationPerHour);
    this.maxWeeklyBudgetUsd = Math.max(0, options.maxWeeklyBudgetUsd);
    this.maxInstallationWeeklyBudgetUsd = Math.max(
      0,
      options.maxInstallationWeeklyBudgetUsd ?? DEFAULT_MAX_INSTALLATION_WEEKLY_BUDGET_USD,
    );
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

  async putRepositoryConfig(
    installationId: number,
    repositoryId: number,
    config: RepositoryConfig,
    updatedAt: string = new Date().toISOString(),
  ): Promise<void> {
    const validated = RepositoryConfigSchema.parse(config);
    await this.docClient.send(
      new PutCommand({
        TableName: this.tableName,
        Item: {
          pk: `repo-config#${String(installationId)}#${String(repositoryId)}`,
          sk: 'CONFIG',
          entityType: 'REPOSITORY_CONFIG',
          installationId,
          repositoryId,
          config: validated,
          updatedAt,
          gsi2pk: buildInstallationItemsGsiKey(installationId),
          gsi2sk: `CONFIG#${String(repositoryId)}`,
        },
      }),
    );
  }

  async deleteRepositoryConfig(installationId: number, repositoryId: number): Promise<void> {
    await this.docClient.send(
      new DeleteCommand({
        TableName: this.tableName,
        Key: {
          pk: `repo-config#${String(installationId)}#${String(repositoryId)}`,
          sk: 'CONFIG',
        },
      }),
    );
  }

  async checkAndRecord(
    installationId: number,
    nowMs: number = Date.now(),
  ): Promise<FairnessDecision> {
    const bucket = formatUtcHourBucket(nowMs);
    const pk = `fairness#${String(installationId)}#${bucket}`;
    const ttl = Math.floor(nowMs / 1000) + ONE_HOUR_SECONDS * 2;

    try {
      const result = (await this.docClient.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk, sk: 'COUNTER' },
          UpdateExpression:
            'SET entityType = if_not_exists(entityType, :et), #ttl = if_not_exists(#ttl, :ttl) ADD #count :one',
          ConditionExpression: 'attribute_not_exists(#count) OR #count < :maxPerHour',
          ExpressionAttributeNames: {
            '#ttl': 'ttl',
            '#count': 'count',
          },
          ExpressionAttributeValues: {
            ':et': 'FAIRNESS_COUNTER',
            ':ttl': ttl,
            ':one': 1,
            ':maxPerHour': this.maxPerHour,
          },
          ReturnValues: 'ALL_NEW',
        }),
      )) as { Attributes?: { count?: number } | undefined };

      const count = typeof result.Attributes?.count === 'number' ? result.Attributes.count : 1;
      return {
        allowed: true,
        remaining: Math.max(0, this.maxPerHour - count),
      };
    } catch (error) {
      if (!isConditionalCheckFailed(error)) {
        throw error;
      }
      const nextHourMs =
        (Math.floor(nowMs / (ONE_HOUR_SECONDS * 1000)) + 1) * ONE_HOUR_SECONDS * 1000;
      const baseRetrySeconds = Math.max(1, Math.ceil((nextHourMs - nowMs) / 1000));
      // Add bounded jitter to avoid thundering-herd retries at the exact UTC hour boundary.
      const jitterSeconds = Math.floor(Math.random() * 60);
      return {
        allowed: false,
        retryAfterSeconds: Math.min(ONE_HOUR_SECONDS + 60, baseRetrySeconds + jitterSeconds),
      };
    }
  }

  async recordCost(
    costUsd: number,
    nowMs: number = Date.now(),
    installationId?: number,
  ): Promise<void> {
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

    if (installationId !== undefined) {
      await this.docClient.send(
        new UpdateCommand({
          TableName: this.tableName,
          Key: { pk: `budget#installation#${String(installationId)}`, sk: `DAY#${day}` },
          UpdateExpression:
            'SET entityType = if_not_exists(entityType, :et), installationId = if_not_exists(installationId, :iid), gsi2pk = if_not_exists(gsi2pk, :gsi2pk), gsi2sk = if_not_exists(gsi2sk, :gsi2sk), #ttl = if_not_exists(#ttl, :ttl) ADD spendMicroUsd :delta',
          ExpressionAttributeNames: {
            '#ttl': 'ttl',
          },
          ExpressionAttributeValues: {
            ':et': 'INSTALLATION_BUDGET_BUCKET',
            ':iid': installationId,
            ':gsi2pk': buildInstallationItemsGsiKey(installationId),
            ':gsi2sk': `BUDGET#DAY#${day}`,
            ':ttl': ttl,
            ':delta': deltaMicroUsd,
          },
        }),
      );
    }
  }

  async getRollingSpendUsd(nowMs: number = Date.now(), installationId?: number): Promise<number> {
    const pk =
      installationId !== undefined
        ? `budget#installation#${String(installationId)}`
        : 'budget#global';
    let pendingKeys: Array<{ pk: string; sk: string }> = [];
    for (let i = 0; i < 7; i += 1) {
      const day = formatUtcDayBucket(nowMs - i * DAY_SECONDS * 1000);
      pendingKeys.push({ pk, sk: `DAY#${day}` });
    }

    const backoffsMs = [50, 150, 300];
    let totalMicroUsd = 0;
    for (let attempt = 0; attempt <= backoffsMs.length && pendingKeys.length > 0; attempt += 1) {
      if (attempt > 0) {
        const delayMs = backoffsMs[attempt - 1] ?? 300;
        await new Promise<void>((resolve) => {
          setTimeout(resolve, delayMs);
        });
      }
      const result = (await this.docClient.send(
        new BatchGetCommand({
          RequestItems: {
            [this.tableName]: { Keys: pendingKeys },
          },
        }),
      )) as {
        Responses?: Record<string, Array<{ spendMicroUsd?: number }>> | undefined;
        UnprocessedKeys?: Record<string, { Keys?: Array<{ pk: string; sk: string }> }> | undefined;
      };

      const rows = result.Responses?.[this.tableName] ?? [];
      for (const row of rows) {
        if (typeof row.spendMicroUsd === 'number' && Number.isFinite(row.spendMicroUsd)) {
          totalMicroUsd += row.spendMicroUsd;
        }
      }

      pendingKeys = result.UnprocessedKeys?.[this.tableName]?.Keys ?? [];
    }

    if (pendingKeys.length > 0) {
      const throttlingError = new Error(
        'DynamoDB BatchGetCommand left unprocessed cost-budget keys after retries.',
      );
      throttlingError.name = 'ProvisionedThroughputExceededException';
      throw throttlingError;
    }

    return Number((totalMicroUsd / MICRO_USD_SCALE).toFixed(8));
  }

  async isBudgetExceeded(nowMs: number = Date.now(), installationId?: number): Promise<boolean> {
    if ((await this.getRollingSpendUsd(nowMs)) >= this.maxWeeklyBudgetUsd) {
      return true;
    }
    if (installationId !== undefined) {
      return (
        (await this.getRollingSpendUsd(nowMs, installationId)) >=
        this.maxInstallationWeeklyBudgetUsd
      );
    }
    return false;
  }

  async recordReviewFindings(input: RecordReviewFindingsInput): Promise<void> {
    if (input.findings.length === 0) {
      return;
    }

    const recordedMs = Date.parse(input.recordedAt);
    const ttl =
      (Number.isFinite(recordedMs)
        ? Math.floor(recordedMs / 1000)
        : Math.floor(Date.now() / 1000)) +
      90 * DAY_SECONDS;
    const gsi2pk = buildInstallationItemsGsiKey(input.installationId);

    for (const finding of input.findings) {
      await this.docClient.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            pk: input.reviewId,
            sk: buildFindingSortKey(finding.finding_id),
            entityType: 'REVIEW_FINDING',
            reviewId: input.reviewId,
            installationId: input.installationId,
            repositoryId: input.repositoryId,
            findingId: finding.finding_id,
            path: finding.path,
            lineStart: finding.line_start,
            lineEnd: finding.line_end,
            side: finding.side,
            severity: finding.severity,
            confidence: finding.confidence,
            category: finding.category,
            cweId: finding.cwe_id,
            placement: finding.placement,
            source: [...finding.source],
            recordedAt: input.recordedAt,
            ttl,
            gsi2pk,
            gsi2sk: `FINDING#${input.reviewId}#${finding.finding_id}`,
          },
        }),
      );
    }
  }

  async recordFindingFeedback(input: RecordFindingFeedbackInput): Promise<void> {
    const updateParts = [
      'feedbackLabel = :label',
      'feedbackRecordedBy = :recordedBy',
      'feedbackRecordedAt = :recordedAt',
    ];
    const exprValues: Record<string, unknown> = {
      ':label': input.label,
      ':recordedBy': input.recordedBy,
      ':recordedAt': input.recordedAt,
    };

    if (input.note !== undefined && input.note.trim().length > 0) {
      updateParts.push('feedbackNote = :note');
      exprValues[':note'] = input.note.trim().slice(0, 500);
    }

    await this.docClient.send(
      new UpdateCommand({
        TableName: this.tableName,
        Key: {
          pk: input.reviewId,
          sk: buildFindingSortKey(input.findingId),
        },
        UpdateExpression: `SET ${updateParts.join(', ')}`,
        ConditionExpression: 'attribute_exists(pk)',
        ExpressionAttributeValues: exprValues,
      }),
    );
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
          modelCalls: input.usage.modelCalls ?? 1,
          recordedAt: input.recordedAt,
          ttl,
          gsi2pk: buildInstallationItemsGsiKey(input.installationId),
          gsi2sk: `USAGE#${input.reviewId}`,
        },
      }),
    );
  }

  async recordUniquePrReviewedIfAbsent(input: {
    readonly installationId: number;
    readonly repositoryId: number;
    readonly pullNumber: number;
    readonly recordedAtMs: number;
  }): Promise<boolean> {
    // True rolling 7-day deduplication (Section 19.4) instead of ISO calendar weeks.
    const sevenDaysAgoMs = input.recordedAtMs - 7 * DAY_SECONDS * 1000;
    const ttl = Math.floor(input.recordedAtMs / 1000) + 14 * DAY_SECONDS;
    try {
      await this.docClient.send(
        new PutCommand({
          TableName: this.tableName,
          Item: {
            pk: `pr-unique#${String(input.installationId)}#${String(input.repositoryId)}#${String(input.pullNumber)}`,
            sk: 'REVIEWED',
            entityType: 'UNIQUE_PR_WEEK',
            installationId: input.installationId,
            repositoryId: input.repositoryId,
            pullNumber: input.pullNumber,
            lastReviewedAtMs: input.recordedAtMs,
            ttl,
            gsi2pk: buildInstallationItemsGsiKey(input.installationId),
            gsi2sk: `UNIQUE_PR#${String(input.repositoryId)}#${String(input.pullNumber)}`,
          },
          ConditionExpression: 'attribute_not_exists(pk) OR lastReviewedAtMs <= :sevenDaysAgoMs',
          ExpressionAttributeValues: {
            ':sevenDaysAgoMs': sevenDaysAgoMs,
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
}
