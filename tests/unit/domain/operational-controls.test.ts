import { describe, expect, it } from 'vitest';
import {
  CostBudgetTracker,
  InstallationFairnessLimiter,
  loadOperationalControls,
} from '../../../src/domain/policies/operational-controls.js';

describe('operational controls, kill switches, fairness, and budget tracker', () => {
  it('loads default operational controls and supports emergency kill-switch env flags', () => {
    const defaults = loadOperationalControls({});
    expect(defaults).toEqual({
      aiAnalysisEnabled: true,
      inlinePublicationEnabled: true,
      maxCostPerReviewUsd: 0.05,
      maxWeeklyBudgetUsd: 150,
      maxInstallationWeeklyBudgetUsd: 25,
      maxReviewsPerInstallationPerHour: 30,
      maxModelCallsPerReview: 3,
    });

    const disabled = loadOperationalControls({
      ENABLE_AI_ANALYSIS: 'false',
      ENABLE_INLINE_PUBLICATION: '0',
      MAX_COST_PER_REVIEW_USD: '0.02',
      MAX_WEEKLY_BUDGET_USD: '75',
      MAX_INSTALLATION_WEEKLY_BUDGET_USD: '12.5',
      MAX_REVIEWS_PER_INSTALLATION_PER_HOUR: '12',
      MAX_MODEL_CALLS_PER_REVIEW: '5',
    });

    expect(disabled.aiAnalysisEnabled).toBe(false);
    expect(disabled.inlinePublicationEnabled).toBe(false);
    expect(disabled.maxCostPerReviewUsd).toBe(0.02);
    expect(disabled.maxWeeklyBudgetUsd).toBe(75);
    expect(disabled.maxInstallationWeeklyBudgetUsd).toBe(12.5);
    expect(disabled.maxReviewsPerInstallationPerHour).toBe(12);
    expect(disabled.maxModelCallsPerReview).toBe(5);

    expect(() =>
      loadOperationalControls({
        ENABLE_AI_ANALYSIS: 'maybe',
      }),
    ).toThrow(/boolean flag/i);
  });

  it('enforces per-installation sliding-window fairness without starving other installations', () => {
    const limiter = new InstallationFairnessLimiter({
      maxPerWindow: 2,
      windowMs: 60 * 60 * 1000,
    });

    const t0 = 1_000_000;
    expect(limiter.checkAndRecord(101, t0)).toEqual({ allowed: true, remaining: 1 });
    expect(limiter.checkAndRecord(101, t0 + 1_000)).toEqual({ allowed: true, remaining: 0 });

    const throttled = limiter.checkAndRecord(101, t0 + 2_000);
    expect(throttled.allowed).toBe(false);
    if (!throttled.allowed) {
      expect(throttled.retryAfterSeconds).toBeGreaterThanOrEqual(3598);
    }

    // Separate installation remains completely unaffected.
    expect(limiter.checkAndRecord(202, t0 + 2_000)).toEqual({ allowed: true, remaining: 1 });

    // Window expires cleanly after previous entries age out.
    expect(limiter.checkAndRecord(101, t0 + 60 * 60 * 1000 + 1_001)).toEqual({
      allowed: true,
      remaining: 1,
    });
  });

  it('tracks rolling 7-day AI spend and triggers budget ceiling kill switch', () => {
    const tracker = new CostBudgetTracker({
      maxWeeklyBudgetUsd: 1.0,
    });

    const day0 = 10_000_000;
    expect(tracker.isBudgetExceeded(day0)).toBe(false);

    tracker.recordCost(0.6, day0);
    expect(tracker.getRollingSpendUsd(day0)).toBeCloseTo(0.6, 6);
    expect(tracker.isBudgetExceeded(day0)).toBe(false);

    tracker.recordCost(0.45, day0 + 1_000);
    expect(tracker.getRollingSpendUsd(day0 + 1_000)).toBeCloseTo(1.05, 6);
    expect(tracker.isBudgetExceeded(day0 + 1_000)).toBe(true);

    // Entries older than 7 days prune cleanly.
    const day8 = day0 + 8 * 24 * 60 * 60 * 1000;
    expect(tracker.getRollingSpendUsd(day8)).toBe(0);
    expect(tracker.isBudgetExceeded(day8)).toBe(false);
  });
});
