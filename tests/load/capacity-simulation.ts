import type { ReviewJobState } from '../../src/domain/review/types.js';

export interface SimulatedPrJobRecord {
  readonly installationId: number;
  readonly repositoryId: number;
  readonly pullNumber: number;
  readonly headSha: string;
  readonly outcome: ReviewJobState;
  readonly latencyMs: number;
  readonly estimatedCostUsd: number;
  readonly isDuplicateDelivery: boolean;
}

export interface CapacityReportOptions {
  readonly maxObservedConcurrency: number;
  readonly fairnessThrottledCount: number;
}

export interface CapacityReport {
  readonly totalDeliveriesProcessed: number;
  readonly duplicateDeliveriesIgnored: number;
  readonly uniquePrsTotal: number;
  readonly uniquePrsCompleted: number;
  readonly revisionJobsCompleted: number;
  readonly supersededJobs: number;
  readonly skippedJobs: number;
  readonly partialJobs: number;
  readonly failedJobs: number;
  readonly dlqCount: number;
  readonly p50LatencyMs: number;
  readonly p95LatencyMs: number;
  readonly totalEstimatedCostUsd: number;
  readonly averageCostPerCompletedPrUsd: number;
  readonly maxObservedConcurrency: number;
  readonly fairnessThrottledCount: number;
}

const COMPLETED_OUTCOMES = new Set<ReviewJobState>([
  'COMPLETED',
  'COMPLETED_NO_FINDINGS',
  'PARTIAL',
]);

function percentile(sortedAsc: readonly number[], p: number): number {
  if (sortedAsc.length === 0) {
    return 0;
  }
  const index = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil(sortedAsc.length * p) - 1));
  return sortedAsc[index] ?? 0;
}

/**
 * Computes Section 16.7 & 19.4 throughput, latency, cost, and resilience metrics,
 * reporting distinct completed PRs separately from head-SHA revisions and duplicate redeliveries.
 */
export function computeCapacityReport(
  records: readonly SimulatedPrJobRecord[],
  options: CapacityReportOptions,
): CapacityReport {
  let duplicateDeliveriesIgnored = 0;
  let revisionJobsCompleted = 0;
  let supersededJobs = 0;
  let skippedJobs = 0;
  let partialJobs = 0;
  let failedJobs = 0;
  let totalEstimatedCostUsd = 0;
  const latencies: number[] = [];
  const latestByUniquePr = new Map<string, SimulatedPrJobRecord>();

  for (const record of records) {
    if (record.isDuplicateDelivery) {
      duplicateDeliveriesIgnored += 1;
      continue;
    }

    latencies.push(record.latencyMs);
    totalEstimatedCostUsd += record.estimatedCostUsd;

    const prKey = `${String(record.installationId)}#${String(record.repositoryId)}#${String(record.pullNumber)}`;
    latestByUniquePr.set(prKey, record);

    if (COMPLETED_OUTCOMES.has(record.outcome)) {
      revisionJobsCompleted += 1;
    }
    if (record.outcome === 'PARTIAL') {
      partialJobs += 1;
    } else if (record.outcome === 'SUPERSEDED') {
      supersededJobs += 1;
    } else if (record.outcome === 'SKIPPED') {
      skippedJobs += 1;
    } else if (record.outcome === 'FAILED_RETRYABLE' || record.outcome === 'FAILED_PERMANENT') {
      failedJobs += 1;
    }
  }

  let uniquePrsCompleted = 0;
  for (const latest of latestByUniquePr.values()) {
    if (COMPLETED_OUTCOMES.has(latest.outcome)) {
      uniquePrsCompleted += 1;
    }
  }

  const sortedLatencies = [...latencies].sort((a, b) => a - b);
  const denominator = Math.max(1, revisionJobsCompleted);

  return {
    totalDeliveriesProcessed: records.length,
    duplicateDeliveriesIgnored,
    uniquePrsTotal: latestByUniquePr.size,
    uniquePrsCompleted,
    revisionJobsCompleted,
    supersededJobs,
    skippedJobs,
    partialJobs,
    failedJobs,
    dlqCount: failedJobs,
    p50LatencyMs: Number(percentile(sortedLatencies, 0.5).toFixed(2)),
    p95LatencyMs: Number(percentile(sortedLatencies, 0.95).toFixed(2)),
    totalEstimatedCostUsd: Number(totalEstimatedCostUsd.toFixed(6)),
    averageCostPerCompletedPrUsd: Number((totalEstimatedCostUsd / denominator).toFixed(6)),
    maxObservedConcurrency: options.maxObservedConcurrency,
    fairnessThrottledCount: options.fairnessThrottledCount,
  };
}
