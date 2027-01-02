import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { GetQueueAttributesCommand, SQSClient } from '@aws-sdk/client-sqs';
import { DynamoDBDocumentClient, ScanCommand } from '@aws-sdk/lib-dynamodb';

export interface WeeklyJobEntry {
  readonly reviewId: string;
  readonly installationId: number;
  readonly repositoryId: number;
  readonly pullNumber: number;
  readonly status: string;
  readonly createdAt: string;
}

export interface WeeklyUsageEntry {
  readonly reviewId: string;
  readonly estimatedCostUsd: number;
  readonly durationMs: number;
  readonly recordedAt: string;
}

export interface WeeklyFindingEntry {
  readonly severity: string;
  readonly feedbackLabel?: string | undefined;
  readonly recordedAt: string;
}

export interface WeeklyAcceptanceReportInput {
  readonly windowStartIso: string;
  readonly windowEndIso: string;
  readonly jobs: readonly WeeklyJobEntry[];
  readonly usages: readonly WeeklyUsageEntry[];
  readonly findings: readonly WeeklyFindingEntry[];
  readonly queueDepth: number | null;
  readonly dlqDepth: number | null;
}

export interface WeeklyAcceptanceReport {
  readonly windowStartIso: string;
  readonly windowEndIso: string;
  readonly eligibleJobsReceived: number;
  readonly countsByStatus: {
    readonly COMPLETED: number;
    readonly COMPLETED_NO_FINDINGS: number;
    readonly PARTIAL: number;
    readonly SKIPPED: number;
    readonly FAILED_PERMANENT: number;
    readonly SUPERSEDED: number;
    readonly CANCELLED: number;
    readonly OTHER: number;
  };
  readonly uniquePrsReviewed: number;
  readonly revisionJobsCompleted: number;
  readonly target500PrsMet: boolean;
  readonly p50DurationMs: number;
  readonly p95DurationMs: number;
  readonly totalWeeklyCostUsd: number;
  readonly averageCostPerCompletedReviewUsd: number;
  readonly queueDepth: number | null;
  readonly dlqDepth: number | null;
  readonly findingsPublishedTotal: number;
  readonly findingsBySeverity: {
    readonly critical: number;
    readonly high: number;
    readonly medium: number;
    readonly low: number;
    readonly informational: number;
  };
  readonly feedbackCounts: {
    readonly valid: number;
    readonly false_positive: number;
    readonly noisy: number;
    readonly helpful: number;
  };
  readonly falsePositiveRate: number | null;
}

function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index] ?? 0;
}

function inWindow(iso: string, startMs: number, endMs: number): boolean {
  const ts = Date.parse(iso);
  return Number.isFinite(ts) && ts >= startMs && ts <= endMs;
}

/**
 * Pure aggregation computing the Section 19.4 rolling 7-day acceptance report.
 */
export function computeWeeklyAcceptanceReport(
  input: WeeklyAcceptanceReportInput,
): WeeklyAcceptanceReport {
  const startMs = Date.parse(input.windowStartIso);
  const endMs = Date.parse(input.windowEndIso);

  const countsByStatus = {
    COMPLETED: 0,
    COMPLETED_NO_FINDINGS: 0,
    PARTIAL: 0,
    SKIPPED: 0,
    FAILED_PERMANENT: 0,
    SUPERSEDED: 0,
    CANCELLED: 0,
    OTHER: 0,
  };

  const uniquePrKeys = new Set<string>();
  let revisionJobsCompleted = 0;
  let eligibleJobsReceived = 0;

  for (const job of input.jobs) {
    if (!inWindow(job.createdAt, startMs, endMs)) {
      continue;
    }
    eligibleJobsReceived += 1;
    switch (job.status) {
      case 'COMPLETED':
        countsByStatus.COMPLETED += 1;
        revisionJobsCompleted += 1;
        uniquePrKeys.add(
          `${String(job.installationId)}#${String(job.repositoryId)}#${String(job.pullNumber)}`,
        );
        break;
      case 'COMPLETED_NO_FINDINGS':
        countsByStatus.COMPLETED_NO_FINDINGS += 1;
        revisionJobsCompleted += 1;
        uniquePrKeys.add(
          `${String(job.installationId)}#${String(job.repositoryId)}#${String(job.pullNumber)}`,
        );
        break;
      case 'PARTIAL':
        countsByStatus.PARTIAL += 1;
        break;
      case 'SKIPPED':
        countsByStatus.SKIPPED += 1;
        break;
      case 'FAILED_PERMANENT':
        countsByStatus.FAILED_PERMANENT += 1;
        break;
      case 'SUPERSEDED':
        countsByStatus.SUPERSEDED += 1;
        break;
      case 'CANCELLED':
        countsByStatus.CANCELLED += 1;
        break;
      default:
        countsByStatus.OTHER += 1;
        break;
    }
  }

  const durations: number[] = [];
  let totalWeeklyCostUsd = 0;
  for (const usage of input.usages) {
    if (!inWindow(usage.recordedAt, startMs, endMs)) {
      continue;
    }
    if (Number.isFinite(usage.durationMs) && usage.durationMs >= 0) {
      durations.push(usage.durationMs);
    }
    if (Number.isFinite(usage.estimatedCostUsd) && usage.estimatedCostUsd > 0) {
      totalWeeklyCostUsd += usage.estimatedCostUsd;
    }
  }
  durations.sort((a, b) => a - b);

  const findingsBySeverity = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    informational: 0,
  };
  const feedbackCounts = {
    valid: 0,
    false_positive: 0,
    noisy: 0,
    helpful: 0,
  };
  let findingsPublishedTotal = 0;

  for (const finding of input.findings) {
    if (!inWindow(finding.recordedAt, startMs, endMs)) {
      continue;
    }
    findingsPublishedTotal += 1;
    switch (finding.severity) {
      case 'critical':
        findingsBySeverity.critical += 1;
        break;
      case 'high':
        findingsBySeverity.high += 1;
        break;
      case 'medium':
        findingsBySeverity.medium += 1;
        break;
      case 'low':
        findingsBySeverity.low += 1;
        break;
      case 'informational':
        findingsBySeverity.informational += 1;
        break;
      default:
        break;
    }
    switch (finding.feedbackLabel) {
      case 'valid':
        feedbackCounts.valid += 1;
        break;
      case 'false_positive':
        feedbackCounts.false_positive += 1;
        break;
      case 'noisy':
        feedbackCounts.noisy += 1;
        break;
      case 'helpful':
        feedbackCounts.helpful += 1;
        break;
      default:
        break;
    }
  }

  const totalFeedback =
    feedbackCounts.valid +
    feedbackCounts.false_positive +
    feedbackCounts.noisy +
    feedbackCounts.helpful;
  const falsePositiveRate =
    totalFeedback > 0 ? Number((feedbackCounts.false_positive / totalFeedback).toFixed(4)) : null;

  const uniquePrsReviewed = uniquePrKeys.size;
  const roundedTotalCost = Number(totalWeeklyCostUsd.toFixed(8));
  const averageCostPerCompletedReviewUsd =
    revisionJobsCompleted > 0 ? Number((roundedTotalCost / revisionJobsCompleted).toFixed(8)) : 0;

  return {
    windowStartIso: input.windowStartIso,
    windowEndIso: input.windowEndIso,
    eligibleJobsReceived,
    countsByStatus,
    uniquePrsReviewed,
    revisionJobsCompleted,
    target500PrsMet: uniquePrsReviewed >= 500,
    p50DurationMs: percentile(durations, 50),
    p95DurationMs: percentile(durations, 95),
    totalWeeklyCostUsd: roundedTotalCost,
    averageCostPerCompletedReviewUsd,
    queueDepth: input.queueDepth,
    dlqDepth: input.dlqDepth,
    findingsPublishedTotal,
    findingsBySeverity,
    feedbackCounts,
    falsePositiveRate,
  };
}

async function fetchQueueDepth(sqsClient: SQSClient, queueUrl?: string): Promise<number | null> {
  if (!queueUrl) {
    return null;
  }
  const resp = await sqsClient.send(
    new GetQueueAttributesCommand({
      QueueUrl: queueUrl,
      AttributeNames: ['ApproximateNumberOfMessages'],
    }),
  );
  const raw = resp.Attributes?.['ApproximateNumberOfMessages'];
  const parsed = raw !== undefined ? Number(raw) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let tableName = process.env['TABLE_NAME'];
  let queueUrl = process.env['REVIEW_QUEUE_URL'];
  let dlqUrl = process.env['REVIEW_DLQ_URL'];
  let days = 7;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--table-name' && next) {
      tableName = next;
      i += 1;
    } else if (arg === '--queue-url' && next) {
      queueUrl = next;
      i += 1;
    } else if (arg === '--dlq-url' && next) {
      dlqUrl = next;
      i += 1;
    } else if (arg === '--days' && next) {
      const parsed = Number(next);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 90) {
        throw new Error(`Invalid --days value: "${next}". Expected integer 1..90.`);
      }
      days = parsed;
      i += 1;
    }
  }

  if (!tableName) {
    throw new Error('Missing --table-name (or TABLE_NAME environment variable).');
  }

  const end = new Date();
  const start = new Date(end.getTime() - days * 86_400_000);
  const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const sqsClient = new SQSClient({});

  const jobs: WeeklyJobEntry[] = [];
  const usages: WeeklyUsageEntry[] = [];
  const findings: WeeklyFindingEntry[] = [];

  // Offline operator reporting script — paginated scan is intentionally never used in Lambda hot paths.
  let lastKey: Record<string, unknown> | undefined;
  do {
    const result = (await docClient.send(
      new ScanCommand({
        TableName: tableName,
        ...(lastKey !== undefined ? { ExclusiveStartKey: lastKey } : {}),
      }),
    )) as {
      Items?: Array<Record<string, unknown>> | undefined;
      LastEvaluatedKey?: Record<string, unknown> | undefined;
    };

    for (const item of result.Items ?? []) {
      const entityType = item['entityType'];
      if (
        entityType === 'REVIEW_JOB' &&
        typeof item['reviewId'] === 'string' &&
        typeof item['installationId'] === 'number' &&
        typeof item['repositoryId'] === 'number' &&
        typeof item['pullNumber'] === 'number' &&
        typeof item['status'] === 'string' &&
        typeof item['createdAt'] === 'string'
      ) {
        jobs.push({
          reviewId: item['reviewId'],
          installationId: item['installationId'],
          repositoryId: item['repositoryId'],
          pullNumber: item['pullNumber'],
          status: item['status'],
          createdAt: item['createdAt'],
        });
      } else if (
        entityType === 'REVIEW_USAGE' &&
        typeof item['reviewId'] === 'string' &&
        typeof item['estimatedCostUsd'] === 'number' &&
        typeof item['durationMs'] === 'number' &&
        typeof item['recordedAt'] === 'string'
      ) {
        usages.push({
          reviewId: item['reviewId'],
          estimatedCostUsd: item['estimatedCostUsd'],
          durationMs: item['durationMs'],
          recordedAt: item['recordedAt'],
        });
      } else if (
        entityType === 'REVIEW_FINDING' &&
        typeof item['severity'] === 'string' &&
        typeof item['recordedAt'] === 'string'
      ) {
        findings.push({
          severity: item['severity'],
          ...(typeof item['feedbackLabel'] === 'string'
            ? { feedbackLabel: item['feedbackLabel'] }
            : {}),
          recordedAt: item['recordedAt'],
        });
      }
    }

    lastKey = result.LastEvaluatedKey;
  } while (lastKey !== undefined);

  const [queueDepth, dlqDepth] = await Promise.all([
    fetchQueueDepth(sqsClient, queueUrl),
    fetchQueueDepth(sqsClient, dlqUrl),
  ]);

  const report = computeWeeklyAcceptanceReport({
    windowStartIso: start.toISOString(),
    windowEndIso: end.toISOString(),
    jobs,
    usages,
    findings,
    queueDepth,
    dlqDepth,
  });

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

const isDirectExecution =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Weekly report CLI failed';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
