import { describe, expect, it } from 'vitest';
import { computeWeeklyAcceptanceReport } from '../../../scripts/generate-weekly-report.js';

describe('computeWeeklyAcceptanceReport', () => {
  it('computes Section 19.4 unique PR count separately from revision jobs, latency, cost, findings, and FP rate', () => {
    const report = computeWeeklyAcceptanceReport({
      windowStartIso: '2026-12-26T00:00:00.000Z',
      windowEndIso: '2027-01-02T00:00:00.000Z',
      jobs: [
        {
          reviewId: 'r1',
          installationId: 1,
          repositoryId: 10,
          pullNumber: 1,
          status: 'COMPLETED',
          createdAt: '2026-12-28T00:00:00.000Z',
        },
        // Second revision of the SAME PR (1#10#1) -> counts toward revisions, NOT uniquePrsReviewed
        {
          reviewId: 'r2',
          installationId: 1,
          repositoryId: 10,
          pullNumber: 1,
          status: 'COMPLETED_NO_FINDINGS',
          createdAt: '2026-12-29T00:00:00.000Z',
        },
        {
          reviewId: 'r3',
          installationId: 1,
          repositoryId: 10,
          pullNumber: 2,
          status: 'PARTIAL',
          createdAt: '2026-12-30T00:00:00.000Z',
        },
        {
          reviewId: 'r4',
          installationId: 1,
          repositoryId: 10,
          pullNumber: 3,
          status: 'SKIPPED',
          createdAt: '2026-12-30T01:00:00.000Z',
        },
        {
          reviewId: 'r5',
          installationId: 1,
          repositoryId: 10,
          pullNumber: 4,
          status: 'SUPERSEDED',
          createdAt: '2026-12-30T02:00:00.000Z',
        },
        // Outside window -> excluded
        {
          reviewId: 'r-old',
          installationId: 1,
          repositoryId: 10,
          pullNumber: 99,
          status: 'COMPLETED',
          createdAt: '2026-12-20T00:00:00.000Z',
        },
      ],
      usages: [
        {
          reviewId: 'r1',
          estimatedCostUsd: 0.01,
          durationMs: 1000,
          recordedAt: '2026-12-28T00:00:00.000Z',
        },
        {
          reviewId: 'r2',
          estimatedCostUsd: 0.02,
          durationMs: 3000,
          recordedAt: '2026-12-29T00:00:00.000Z',
        },
        {
          reviewId: 'r3',
          estimatedCostUsd: 0.005,
          durationMs: 2000,
          recordedAt: '2026-12-30T00:00:00.000Z',
        },
      ],
      findings: [
        {
          severity: 'high',
          feedbackLabel: 'valid',
          recordedAt: '2026-12-28T00:00:00.000Z',
        },
        {
          severity: 'medium',
          feedbackLabel: 'false_positive',
          recordedAt: '2026-12-28T00:00:00.000Z',
        },
        {
          severity: 'low',
          recordedAt: '2026-12-28T00:00:00.000Z',
        },
      ],
      queueDepth: 3,
      dlqDepth: 0,
    });

    expect(report.eligibleJobsReceived).toBe(5);
    expect(report.uniquePrsReviewed).toBe(1);
    expect(report.revisionJobsCompleted).toBe(2);
    expect(report.target500PrsMet).toBe(false);
    expect(report.countsByStatus.COMPLETED).toBe(1);
    expect(report.countsByStatus.COMPLETED_NO_FINDINGS).toBe(1);
    expect(report.countsByStatus.PARTIAL).toBe(1);
    expect(report.countsByStatus.SKIPPED).toBe(1);
    expect(report.countsByStatus.SUPERSEDED).toBe(1);
    expect(report.p50DurationMs).toBe(2000);
    expect(report.p95DurationMs).toBe(3000);
    expect(report.totalWeeklyCostUsd).toBeCloseTo(0.035, 6);
    expect(report.averageCostPerCompletedReviewUsd).toBeCloseTo(0.0175, 6);
    expect(report.findingsPublishedTotal).toBe(3);
    expect(report.findingsBySeverity).toEqual({
      critical: 0,
      high: 1,
      medium: 1,
      low: 1,
      informational: 0,
    });
    expect(report.feedbackCounts).toEqual({
      valid: 1,
      false_positive: 1,
      noisy: 0,
      helpful: 0,
    });
    expect(report.falsePositiveRate).toBe(0.5);
    expect(report.queueDepth).toBe(3);
    expect(report.dlqDepth).toBe(0);
  });
});
