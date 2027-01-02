import { z } from 'zod';

const ONE_HOUR_MS = 60 * 60 * 1000;
const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

export interface OperationalControlsConfig {
  readonly aiAnalysisEnabled: boolean;
  readonly inlinePublicationEnabled: boolean;
  readonly maxCostPerReviewUsd: number;
  readonly maxWeeklyBudgetUsd: number;
  readonly maxInstallationWeeklyBudgetUsd: number;
  readonly maxReviewsPerInstallationPerHour: number;
  readonly maxModelCallsPerReview: number;
}

function parseBooleanFlag(raw: string | undefined, defaultValue: boolean, name: string): boolean {
  if (raw === undefined || raw.trim().length === 0) {
    return defaultValue;
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true' || normalized === '1') {
    return true;
  }
  if (normalized === 'false' || normalized === '0') {
    return false;
  }
  throw new Error(`Invalid boolean flag value for ${name}: "${raw}"`);
}

const OperationalNumbersSchema = z.object({
  maxCostPerReviewUsd: z.coerce.number().positive().max(10).default(0.05),
  maxWeeklyBudgetUsd: z.coerce.number().positive().max(100_000).default(150),
  maxInstallationWeeklyBudgetUsd: z.coerce.number().positive().max(100_000).default(25),
  maxReviewsPerInstallationPerHour: z.coerce.number().int().min(1).max(10_000).default(30),
  maxModelCallsPerReview: z.coerce.number().int().min(1).max(10).default(3),
});

/**
 * Parses operational kill switches, per-review cost ceilings, and installation fairness limits.
 */
export function loadOperationalControls(
  env: NodeJS.ProcessEnv = process.env,
): OperationalControlsConfig {
  const numbers = OperationalNumbersSchema.parse({
    maxCostPerReviewUsd: env['MAX_COST_PER_REVIEW_USD'] || undefined,
    maxWeeklyBudgetUsd: env['MAX_WEEKLY_BUDGET_USD'] || undefined,
    maxInstallationWeeklyBudgetUsd: env['MAX_INSTALLATION_WEEKLY_BUDGET_USD'] || undefined,
    maxReviewsPerInstallationPerHour: env['MAX_REVIEWS_PER_INSTALLATION_PER_HOUR'] || undefined,
    maxModelCallsPerReview: env['MAX_MODEL_CALLS_PER_REVIEW'] || undefined,
  });

  return Object.freeze({
    aiAnalysisEnabled: parseBooleanFlag(env['ENABLE_AI_ANALYSIS'], true, 'ENABLE_AI_ANALYSIS'),
    inlinePublicationEnabled: parseBooleanFlag(
      env['ENABLE_INLINE_PUBLICATION'],
      true,
      'ENABLE_INLINE_PUBLICATION',
    ),
    maxCostPerReviewUsd: numbers.maxCostPerReviewUsd,
    maxWeeklyBudgetUsd: numbers.maxWeeklyBudgetUsd,
    maxInstallationWeeklyBudgetUsd: numbers.maxInstallationWeeklyBudgetUsd,
    maxReviewsPerInstallationPerHour: numbers.maxReviewsPerInstallationPerHour,
    maxModelCallsPerReview: numbers.maxModelCallsPerReview,
  });
}

export type FairnessDecision =
  | { readonly allowed: true; readonly remaining: number }
  | { readonly allowed: false; readonly retryAfterSeconds: number };

/**
 * Sliding-window per-installation fairness limiter preventing any single noisy installation
 * from exhausting shared worker, AI, or GitHub API capacity.
 */
export class InstallationFairnessLimiter {
  private readonly maxPerWindow: number;
  private readonly windowMs: number;
  private readonly timestampsByInstallation = new Map<number, number[]>();

  constructor(options: { readonly maxPerWindow: number; readonly windowMs?: number | undefined }) {
    this.maxPerWindow = Math.max(1, options.maxPerWindow);
    this.windowMs = options.windowMs ?? ONE_HOUR_MS;
  }

  checkAndRecord(installationId: number, nowMs: number = Date.now()): FairnessDecision {
    const cutoff = nowMs - this.windowMs;
    const existing = (this.timestampsByInstallation.get(installationId) ?? []).filter(
      (ts) => ts > cutoff,
    );

    if (existing.length >= this.maxPerWindow) {
      this.timestampsByInstallation.set(installationId, existing);
      const oldest = existing[0] ?? nowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - nowMs) / 1000));
      return {
        allowed: false,
        retryAfterSeconds,
      };
    }

    existing.push(nowMs);
    this.timestampsByInstallation.set(installationId, existing);
    return {
      allowed: true,
      remaining: Math.max(0, this.maxPerWindow - existing.length),
    };
  }
}

interface SpendEntry {
  readonly timestampMs: number;
  readonly costUsd: number;
}

/**
 * Rolling 7-day cost budget tracker acting as an operational spend kill switch.
 */
export class CostBudgetTracker {
  private readonly maxWeeklyBudgetUsd: number;
  private readonly windowMs: number;
  private entries: SpendEntry[] = [];

  constructor(options: {
    readonly maxWeeklyBudgetUsd: number;
    readonly windowMs?: number | undefined;
  }) {
    this.maxWeeklyBudgetUsd = Math.max(0, options.maxWeeklyBudgetUsd);
    this.windowMs = options.windowMs ?? SEVEN_DAYS_MS;
  }

  private prune(nowMs: number): void {
    const cutoff = nowMs - this.windowMs;
    this.entries = this.entries.filter((entry) => entry.timestampMs > cutoff);
  }

  recordCost(costUsd: number, nowMs: number = Date.now()): void {
    this.prune(nowMs);
    if (Number.isFinite(costUsd) && costUsd > 0) {
      this.entries.push({ timestampMs: nowMs, costUsd });
    }
  }

  getRollingSpendUsd(nowMs: number = Date.now()): number {
    this.prune(nowMs);
    let total = 0;
    for (const entry of this.entries) {
      total += entry.costUsd;
    }
    return Number(total.toFixed(8));
  }

  isBudgetExceeded(nowMs: number = Date.now()): boolean {
    return this.getRollingSpendUsd(nowMs) >= this.maxWeeklyBudgetUsd;
  }
}
