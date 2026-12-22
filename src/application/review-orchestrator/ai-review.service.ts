import type { CandidateFinding } from '../../domain/finding/types.js';
import type { PreparedPullRequestContext } from '../../domain/review/context.types.js';
import { getReviewPromptDefinition } from '../../prompts/prompt-versions.js';
import { AppError, isAppError } from '../../shared/errors.js';
import type { Logger } from '../../shared/logger.js';
import type { MetricsEmitter } from '../../shared/metrics.js';
import { DEFAULT_MAX_INPUT_TOKENS, buildReviewPrompt } from './prompt-builder.js';
import type { ReviewProvider, ReviewUsageMetrics } from './review-provider.port.js';
import type { StaticAnalysisResult, StaticAnalyzer } from './scanner.port.js';

const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
const CONSERVATIVE_INPUT_USD_PER_MILLION = 2.5;
const CONSERVATIVE_OUTPUT_USD_PER_MILLION = 10.0;

export interface BudgetTrackerPort {
  recordCost(costUsd: number, nowMs?: number): void | Promise<void>;
  getRollingSpendUsd(nowMs?: number): number | Promise<number>;
  isBudgetExceeded(nowMs?: number): boolean | Promise<boolean>;
}

export class AiProviderCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly cooldownMs: number;
  private consecutiveFailures = 0;
  private openUntilMs = 0;

  constructor(options: { readonly failureThreshold?: number; readonly cooldownMs?: number } = {}) {
    this.failureThreshold = options.failureThreshold ?? 5;
    this.cooldownMs = options.cooldownMs ?? 60_000;
  }

  isOpen(nowMs: number = Date.now()): boolean {
    if (this.openUntilMs === 0) {
      return false;
    }
    if (nowMs >= this.openUntilMs) {
      // Half-open probe: permit one attempt; a single failure immediately re-opens the breaker.
      this.openUntilMs = 0;
      this.consecutiveFailures = Math.max(0, this.failureThreshold - 1);
      return false;
    }
    return true;
  }

  recordSuccess(): void {
    this.consecutiveFailures = 0;
    this.openUntilMs = 0;
  }

  recordFailure(nowMs: number = Date.now()): void {
    this.consecutiveFailures += 1;
    if (this.consecutiveFailures >= this.failureThreshold) {
      this.openUntilMs = nowMs + this.cooldownMs;
    }
  }
}

export interface AiReviewServiceOptions {
  readonly staticAnalyzer: StaticAnalyzer;
  readonly reviewProvider: ReviewProvider;
  readonly logger?: Logger | undefined;
  readonly metrics?: MetricsEmitter | undefined;
  readonly defaultMaxInputTokens?: number | undefined;
  readonly defaultMaxOutputTokens?: number | undefined;
  readonly maxEstimatedCostUsd?: number | undefined;
  readonly allowPartialFallbackOnAiFailure?: boolean | undefined;
  readonly aiAnalysisEnabled?: boolean | undefined;
  readonly budgetTracker?: BudgetTrackerPort | undefined;
  readonly circuitBreaker?: AiProviderCircuitBreaker | undefined;
}

export interface ExecuteAiReviewInput {
  readonly reviewId: string;
  readonly correlationId: string;
  readonly context: PreparedPullRequestContext;
  readonly promptVersion?: string | undefined;
  readonly maxInputTokens?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly maxEstimatedCostUsd?: number | undefined;
}

export type AiExecutionStatus =
  | 'completed'
  | 'abstained'
  | 'skipped_no_files'
  | 'skipped_budget'
  | 'disabled_kill_switch'
  | 'failed'
  | 'invalid_output';

export interface ExecuteAiReviewResult {
  readonly status: 'completed' | 'partial';
  readonly aiStatus: AiExecutionStatus;
  readonly promptVersion: string;
  readonly summary: string;
  readonly staticResult: StaticAnalysisResult;
  readonly staticFindings: readonly CandidateFinding[];
  readonly aiFindings: readonly CandidateFinding[];
  readonly candidateFindings: readonly CandidateFinding[];
  readonly usage: ReviewUsageMetrics | null;
  readonly partialReasons: readonly string[];
  readonly truncatedFilePaths: readonly string[];
  readonly abstained: boolean;
  readonly abstentionReason: string | null;
  readonly scannerDurationMs?: number | undefined;
  readonly aiDurationMs?: number | undefined;
}

function appendUniqueReason(reasons: string[], reason: string): void {
  if (!reasons.includes(reason)) {
    reasons.push(reason);
  }
}

/**
 * Coordinates deterministic static analysis and provider-neutral AI review
 * with token budgets, partial-review fallback, and redacted cost telemetry.
 */
export class AiReviewService {
  private readonly staticAnalyzer: StaticAnalyzer;
  private readonly reviewProvider: ReviewProvider;
  private readonly logger: Logger | undefined;
  private readonly metrics: MetricsEmitter | undefined;
  private readonly defaultMaxInputTokens: number;
  private readonly defaultMaxOutputTokens: number;
  private readonly maxEstimatedCostUsd: number | undefined;
  private readonly allowPartialFallbackOnAiFailure: boolean;
  private readonly aiAnalysisEnabled: boolean;
  private readonly budgetTracker: BudgetTrackerPort | undefined;
  private readonly circuitBreaker: AiProviderCircuitBreaker;

  constructor(options: AiReviewServiceOptions) {
    this.staticAnalyzer = options.staticAnalyzer;
    this.reviewProvider = options.reviewProvider;
    this.logger = options.logger;
    this.metrics = options.metrics;
    this.defaultMaxInputTokens = options.defaultMaxInputTokens ?? DEFAULT_MAX_INPUT_TOKENS;
    this.defaultMaxOutputTokens = options.defaultMaxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    this.maxEstimatedCostUsd = options.maxEstimatedCostUsd;
    this.allowPartialFallbackOnAiFailure = options.allowPartialFallbackOnAiFailure ?? true;
    this.aiAnalysisEnabled = options.aiAnalysisEnabled ?? true;
    this.budgetTracker = options.budgetTracker;
    this.circuitBreaker = options.circuitBreaker ?? new AiProviderCircuitBreaker();
  }

  async execute(input: ExecuteAiReviewInput): Promise<ExecuteAiReviewResult> {
    const promptDef = getReviewPromptDefinition(input.promptVersion);
    const maxInputTokens = input.maxInputTokens ?? this.defaultMaxInputTokens;
    const maxOutputTokens = input.maxOutputTokens ?? this.defaultMaxOutputTokens;
    const maxEstimatedCostUsd = input.maxEstimatedCostUsd ?? this.maxEstimatedCostUsd;

    const staticResult = await this.staticAnalyzer.scan({
      reviewId: input.reviewId,
      correlationId: input.correlationId,
      files: input.context.files,
    });
    const scannerDurationMs = staticResult.reports.reduce((acc, r) => acc + r.durationMs, 0);

    const partialReasons = [...input.context.partialReasons];
    if (staticResult.status !== 'completed') {
      appendUniqueReason(partialReasons, 'static_scanner_partial');
    }

    if (input.context.files.length === 0) {
      return {
        status: partialReasons.length > 0 || input.context.isPartial ? 'partial' : 'completed',
        aiStatus: 'skipped_no_files',
        promptVersion: promptDef.version,
        summary: 'No eligible changed source files were available for AI review.',
        staticResult,
        staticFindings: staticResult.findings,
        aiFindings: [],
        candidateFindings: staticResult.findings,
        usage: null,
        partialReasons,
        truncatedFilePaths: [],
        abstained: false,
        abstentionReason: null,
        scannerDurationMs,
        aiDurationMs: 0,
      };
    }

    if (!this.aiAnalysisEnabled) {
      appendUniqueReason(partialReasons, 'ai_disabled_by_kill_switch');
      this.logger?.warn('AI analysis disabled by operational kill switch', {
        review_id: input.reviewId,
        correlation_id: input.correlationId,
        static_findings_count: staticResult.findings.length,
      });

      return {
        status: 'partial',
        aiStatus: 'disabled_kill_switch',
        promptVersion: promptDef.version,
        summary:
          'AI analysis is disabled by operational configuration; deterministic static analysis findings were preserved.',
        staticResult,
        staticFindings: staticResult.findings,
        aiFindings: [],
        candidateFindings: staticResult.findings,
        usage: null,
        partialReasons,
        truncatedFilePaths: [],
        abstained: false,
        abstentionReason: null,
        scannerDurationMs,
        aiDurationMs: 0,
      };
    }

    if (this.budgetTracker && (await this.budgetTracker.isBudgetExceeded())) {
      appendUniqueReason(partialReasons, 'weekly_budget_kill_switch');
      const rollingSpend = await this.budgetTracker.getRollingSpendUsd();
      this.logger?.warn('AI analysis skipped because rolling weekly budget ceiling was reached', {
        review_id: input.reviewId,
        correlation_id: input.correlationId,
        rolling_spend_usd: rollingSpend,
        static_findings_count: staticResult.findings.length,
      });

      return {
        status: 'partial',
        aiStatus: 'skipped_budget',
        promptVersion: promptDef.version,
        summary:
          'AI analysis skipped because rolling spend reached the configured weekly ceiling; deterministic static analysis findings were preserved.',
        staticResult,
        staticFindings: staticResult.findings,
        aiFindings: [],
        candidateFindings: staticResult.findings,
        usage: null,
        partialReasons,
        truncatedFilePaths: [],
        abstained: false,
        abstentionReason: null,
        scannerDurationMs,
        aiDurationMs: 0,
      };
    }

    if (this.circuitBreaker.isOpen()) {
      appendUniqueReason(partialReasons, 'ai_circuit_breaker_open');
      this.metrics?.increment('AiProviderError', 1, { reason: 'circuit_breaker_open' });
      this.logger?.warn('AI provider circuit breaker open; returning deterministic findings only', {
        review_id: input.reviewId,
        correlation_id: input.correlationId,
        static_findings_count: staticResult.findings.length,
      });

      if (!this.allowPartialFallbackOnAiFailure) {
        throw new AppError({
          code: 'AI_PROVIDER_UNAVAILABLE',
          retryClass: 'retryable',
          message: 'AI provider circuit breaker is open.',
        });
      }

      return {
        status: 'partial',
        aiStatus: 'failed',
        promptVersion: promptDef.version,
        summary:
          'AI analysis temporarily paused by circuit breaker after repeated provider failures; deterministic static analysis findings were preserved.',
        staticResult,
        staticFindings: staticResult.findings,
        aiFindings: [],
        candidateFindings: staticResult.findings,
        usage: null,
        partialReasons,
        truncatedFilePaths: [],
        abstained: false,
        abstentionReason: null,
        scannerDurationMs,
        aiDurationMs: 0,
      };
    }

    let builtPrompt;
    try {
      builtPrompt = buildReviewPrompt({
        context: input.context,
        staticFindings: staticResult.findings,
        promptVersion: promptDef.version,
        maxInputTokens,
      });
    } catch (error) {
      if (isAppError(error) && error.code === 'BUDGET_EXCEEDED') {
        appendUniqueReason(partialReasons, 'ai_budget_exceeded');
        this.logger?.warn('AI review skipped due to prompt token budget limit', {
          review_id: input.reviewId,
          correlation_id: input.correlationId,
          prompt_version: promptDef.version,
          max_input_tokens: maxInputTokens,
        });

        return {
          status: 'partial',
          aiStatus: 'skipped_budget',
          promptVersion: promptDef.version,
          summary: 'AI review skipped because context exceeded the configured input token budget.',
          staticResult,
          staticFindings: staticResult.findings,
          aiFindings: [],
          candidateFindings: staticResult.findings,
          usage: null,
          partialReasons,
          truncatedFilePaths: [],
          abstained: false,
          abstentionReason: null,
          scannerDurationMs,
          aiDurationMs: 0,
        };
      }
      throw error;
    }

    if (builtPrompt.truncatedFilePaths.length > 0) {
      appendUniqueReason(partialReasons, 'prompt_context_truncated');
    }

    if (maxEstimatedCostUsd !== undefined) {
      const upperBoundCostUsd =
        (builtPrompt.estimatedInputTokens / 1_000_000) * CONSERVATIVE_INPUT_USD_PER_MILLION +
        (maxOutputTokens / 1_000_000) * CONSERVATIVE_OUTPUT_USD_PER_MILLION;
      if (upperBoundCostUsd > maxEstimatedCostUsd && builtPrompt.estimatedInputTokens > 0) {
        const estimatedInputOnlyUsd =
          (builtPrompt.estimatedInputTokens / 1_000_000) * CONSERVATIVE_INPUT_USD_PER_MILLION;
        if (estimatedInputOnlyUsd > maxEstimatedCostUsd) {
          appendUniqueReason(partialReasons, 'per_review_cost_budget_exceeded');
          this.logger?.warn('AI review skipped pre-call due to per-review cost cap', {
            review_id: input.reviewId,
            correlation_id: input.correlationId,
            estimated_input_cost_usd: estimatedInputOnlyUsd,
            max_estimated_cost_usd: maxEstimatedCostUsd,
          });
          return {
            status: 'partial',
            aiStatus: 'skipped_budget',
            promptVersion: builtPrompt.promptVersion,
            summary:
              'AI review skipped because estimated cost exceeded the per-review budget cap; deterministic static analysis findings were preserved.',
            staticResult,
            staticFindings: staticResult.findings,
            aiFindings: [],
            candidateFindings: staticResult.findings,
            usage: null,
            partialReasons,
            truncatedFilePaths: builtPrompt.truncatedFilePaths,
            abstained: false,
            abstentionReason: null,
            scannerDurationMs,
            aiDurationMs: 0,
          };
        }
      }
    }

    try {
      const aiResult = await this.reviewProvider.analyze({
        reviewId: input.reviewId,
        correlationId: input.correlationId,
        promptVersion: builtPrompt.promptVersion,
        systemPrompt: builtPrompt.systemPrompt,
        userPrompt: builtPrompt.userPrompt,
        maxOutputTokens,
      });

      if (this.budgetTracker) {
        try {
          await this.budgetTracker.recordCost(aiResult.usage.estimatedCostUsd);
        } catch (budgetErr) {
          this.logger?.warn('Failed to persist AI spend in budgetTracker; continuing', {
            review_id: input.reviewId,
            error: budgetErr,
          });
        }
      }
      this.circuitBreaker.recordSuccess();

      this.metrics?.emit(
        [
          { name: 'AiTokensTotal', value: aiResult.usage.totalTokens, unit: 'Count' },
          { name: 'AiEstimatedCostUsd', value: aiResult.usage.estimatedCostUsd, unit: 'None' },
          { name: 'AiLatencyMs', value: aiResult.usage.durationMs, unit: 'Milliseconds' },
        ],
        { provider: aiResult.usage.provider, model: aiResult.usage.model },
      );

      if (
        maxEstimatedCostUsd !== undefined &&
        aiResult.usage.estimatedCostUsd > maxEstimatedCostUsd
      ) {
        this.logger?.warn('AI review estimated cost exceeded configured threshold', {
          review_id: input.reviewId,
          correlation_id: input.correlationId,
          provider: aiResult.usage.provider,
          model: aiResult.usage.model,
          prompt_version: builtPrompt.promptVersion,
          estimated_cost_usd: aiResult.usage.estimatedCostUsd,
          max_estimated_cost_usd: maxEstimatedCostUsd,
        });
      }

      this.logger?.info('AI review orchestration completed', {
        review_id: input.reviewId,
        correlation_id: input.correlationId,
        provider: aiResult.usage.provider,
        model: aiResult.usage.model,
        prompt_version: builtPrompt.promptVersion,
        input_tokens: aiResult.usage.inputTokens,
        output_tokens: aiResult.usage.outputTokens,
        estimated_cost_usd: aiResult.usage.estimatedCostUsd,
        static_findings_count: staticResult.findings.length,
        ai_findings_count: aiResult.findings.length,
        truncated_files_count: builtPrompt.truncatedFilePaths.length,
        abstained: aiResult.abstained,
      });

      const candidateFindings = [...staticResult.findings, ...aiResult.findings];
      const aiStatus: AiExecutionStatus = aiResult.abstained ? 'abstained' : 'completed';
      const isPartial = input.context.isPartial || partialReasons.length > 0 || aiResult.abstained;

      return {
        status: isPartial ? 'partial' : 'completed',
        aiStatus,
        promptVersion: builtPrompt.promptVersion,
        summary: aiResult.summary,
        staticResult,
        staticFindings: staticResult.findings,
        aiFindings: aiResult.findings,
        candidateFindings,
        usage: aiResult.usage,
        partialReasons,
        truncatedFilePaths: builtPrompt.truncatedFilePaths,
        abstained: aiResult.abstained,
        abstentionReason: aiResult.abstentionReason,
        scannerDurationMs,
        aiDurationMs: aiResult.usage.durationMs,
      };
    } catch (error) {
      if (isAppError(error) && typeof error.metadata?.['estimatedCostUsd'] === 'number') {
        const spentCost = error.metadata['estimatedCostUsd'];
        this.metrics?.emit([{ name: 'AiEstimatedCostUsd', value: spentCost, unit: 'None' }]);
        if (this.budgetTracker) {
          try {
            await this.budgetTracker.recordCost(spentCost);
          } catch (budgetErr) {
            this.logger?.warn('Failed to persist failed-call AI spend in budgetTracker', {
              review_id: input.reviewId,
              error: budgetErr,
            });
          }
        }
      }

      if (isAppError(error) && error.code === 'AI_PROVIDER_RATE_LIMITED') {
        throw error;
      }

      if (isAppError(error) && error.code === 'AI_PROVIDER_UNAVAILABLE') {
        this.circuitBreaker.recordFailure();
      }

      if (
        this.allowPartialFallbackOnAiFailure &&
        isAppError(error) &&
        (error.code === 'AI_PROVIDER_UNAVAILABLE' || error.code === 'AI_OUTPUT_INVALID')
      ) {
        const aiStatus: AiExecutionStatus =
          error.code === 'AI_OUTPUT_INVALID' ? 'invalid_output' : 'failed';
        const partialReason =
          error.code === 'AI_OUTPUT_INVALID' ? 'ai_output_invalid' : 'ai_provider_unavailable';
        appendUniqueReason(partialReasons, partialReason);
        this.metrics?.increment('AiProviderError', 1, { error_code: error.code });

        this.logger?.warn('AI provider failed; returning deterministic static findings only', {
          review_id: input.reviewId,
          correlation_id: input.correlationId,
          error_code: error.code,
          prompt_version: builtPrompt.promptVersion,
          static_findings_count: staticResult.findings.length,
        });

        return {
          status: 'partial',
          aiStatus,
          promptVersion: builtPrompt.promptVersion,
          summary:
            'AI analysis could not complete; deterministic static analysis findings were preserved.',
          staticResult,
          staticFindings: staticResult.findings,
          aiFindings: [],
          candidateFindings: staticResult.findings,
          usage: null,
          partialReasons,
          truncatedFilePaths: builtPrompt.truncatedFilePaths,
          abstained: false,
          abstentionReason: null,
          scannerDurationMs,
          aiDurationMs: 0,
        };
      }

      throw error;
    }
  }
}
