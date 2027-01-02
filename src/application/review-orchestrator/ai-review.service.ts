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
const DEFAULT_MAX_MODEL_CALLS = 3;
const DEFAULT_MAX_REVIEW_DURATION_MS = 90_000;
const CONSERVATIVE_INPUT_USD_PER_MILLION = 2.5;

export interface BudgetTrackerPort {
  recordCost(costUsd: number, nowMs?: number, installationId?: number): void | Promise<void>;
  getRollingSpendUsd(nowMs?: number, installationId?: number): number | Promise<number>;
  isBudgetExceeded(nowMs?: number, installationId?: number): boolean | Promise<boolean>;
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
  readonly defaultMaxModelCalls?: number | undefined;
  readonly maxReviewDurationMs?: number | undefined;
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
  readonly maxModelCalls?: number | undefined;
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
  private readonly defaultMaxModelCalls: number;
  private readonly maxReviewDurationMs: number;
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
    this.defaultMaxModelCalls = Math.max(
      1,
      options.defaultMaxModelCalls ?? DEFAULT_MAX_MODEL_CALLS,
    );
    this.maxReviewDurationMs = options.maxReviewDurationMs ?? DEFAULT_MAX_REVIEW_DURATION_MS;
    this.maxEstimatedCostUsd = options.maxEstimatedCostUsd;
    this.allowPartialFallbackOnAiFailure = options.allowPartialFallbackOnAiFailure ?? true;
    this.aiAnalysisEnabled = options.aiAnalysisEnabled ?? true;
    this.budgetTracker = options.budgetTracker;
    this.circuitBreaker = options.circuitBreaker ?? new AiProviderCircuitBreaker();
  }

  async execute(input: ExecuteAiReviewInput): Promise<ExecuteAiReviewResult> {
    const executionStartMs = Date.now();
    const installationId = input.context.ref.installationId;
    const promptDef = getReviewPromptDefinition(input.promptVersion);
    const maxInputTokens = input.maxInputTokens ?? this.defaultMaxInputTokens;
    const maxOutputTokens = input.maxOutputTokens ?? this.defaultMaxOutputTokens;
    const maxModelCalls = Math.max(1, input.maxModelCalls ?? this.defaultMaxModelCalls);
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

    if (
      this.budgetTracker &&
      (await this.budgetTracker.isBudgetExceeded(undefined, installationId))
    ) {
      appendUniqueReason(partialReasons, 'weekly_budget_kill_switch');
      const rollingSpend = await this.budgetTracker.getRollingSpendUsd(undefined, installationId);
      this.logger?.warn('AI analysis skipped because rolling weekly budget ceiling was reached', {
        review_id: input.reviewId,
        correlation_id: input.correlationId,
        installation_id: installationId,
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

    let remainingFiles = [...input.context.files];
    const allAiFindings: CandidateFinding[] = [];
    const chunkSummaries: string[] = [];
    let accumulatedInputTokens = 0;
    let accumulatedOutputTokens = 0;
    let accumulatedTotalTokens = 0;
    let accumulatedCostUsd = 0;
    let accumulatedDurationMs = 0;
    let accumulatedRepairAttempts = 0;
    let lastProvider = '';
    let lastModel = '';
    let lastPromptVersion = promptDef.version;
    let modelCallsMade = 0;
    let abstainedAny = false;
    let abstentionReason: string | null = null;
    let encounteredAiFallbackError: AiExecutionStatus | null = null;

    while (remainingFiles.length > 0 && modelCallsMade < maxModelCalls) {
      if (modelCallsMade > 0 && Date.now() - executionStartMs >= this.maxReviewDurationMs) {
        appendUniqueReason(partialReasons, 'review_duration_budget_exceeded');
        this.logger?.warn('Stopping multi-chunk AI review due to duration budget', {
          review_id: input.reviewId,
          correlation_id: input.correlationId,
          model_calls_made: modelCallsMade,
          remaining_files: remainingFiles.length,
        });
        break;
      }

      if (
        modelCallsMade > 0 &&
        this.budgetTracker &&
        (await this.budgetTracker.isBudgetExceeded(undefined, installationId))
      ) {
        appendUniqueReason(partialReasons, 'weekly_budget_kill_switch');
        this.logger?.warn('Stopping multi-chunk AI review due to weekly spend budget ceiling', {
          review_id: input.reviewId,
          correlation_id: input.correlationId,
          installation_id: installationId,
          model_calls_made: modelCallsMade,
          remaining_files: remainingFiles.length,
        });
        break;
      }

      let builtPrompt;
      try {
        builtPrompt = buildReviewPrompt({
          context: {
            ...input.context,
            files: remainingFiles,
          },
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
            model_calls_made: modelCallsMade,
          });

          if (modelCallsMade === 0) {
            return {
              status: 'partial',
              aiStatus: 'skipped_budget',
              promptVersion: promptDef.version,
              summary:
                'AI review skipped because context exceeded the configured input token budget.',
              staticResult,
              staticFindings: staticResult.findings,
              aiFindings: [],
              candidateFindings: staticResult.findings,
              usage: null,
              partialReasons,
              truncatedFilePaths: remainingFiles.map((f) => f.path),
              abstained: false,
              abstentionReason: null,
              scannerDurationMs,
              aiDurationMs: 0,
            };
          }
          break;
        }
        throw error;
      }

      if (builtPrompt.includedFilePaths.length === 0) {
        break;
      }

      if (maxEstimatedCostUsd !== undefined) {
        const remainingCostBudgetUsd = maxEstimatedCostUsd - accumulatedCostUsd;
        const estimatedInputOnlyUsd =
          (builtPrompt.estimatedInputTokens / 1_000_000) * CONSERVATIVE_INPUT_USD_PER_MILLION;
        if (
          builtPrompt.estimatedInputTokens > 0 &&
          (remainingCostBudgetUsd <= 0 || estimatedInputOnlyUsd > remainingCostBudgetUsd)
        ) {
          appendUniqueReason(partialReasons, 'per_review_cost_budget_exceeded');
          this.logger?.warn('AI review skipped pre-call due to per-review cost cap', {
            review_id: input.reviewId,
            correlation_id: input.correlationId,
            estimated_input_cost_usd: estimatedInputOnlyUsd,
            remaining_cost_budget_usd: remainingCostBudgetUsd,
            max_estimated_cost_usd: maxEstimatedCostUsd,
            model_calls_made: modelCallsMade,
          });

          if (modelCallsMade === 0) {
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
              truncatedFilePaths: remainingFiles.map((f) => f.path),
              abstained: false,
              abstentionReason: null,
              scannerDurationMs,
              aiDurationMs: 0,
            };
          }
          break;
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

        modelCallsMade += 1;
        lastProvider = aiResult.usage.provider;
        lastModel = aiResult.usage.model;
        lastPromptVersion = builtPrompt.promptVersion;
        accumulatedInputTokens += aiResult.usage.inputTokens;
        accumulatedOutputTokens += aiResult.usage.outputTokens;
        accumulatedTotalTokens += aiResult.usage.totalTokens;
        accumulatedCostUsd = Number(
          (accumulatedCostUsd + aiResult.usage.estimatedCostUsd).toFixed(8),
        );
        accumulatedDurationMs += aiResult.usage.durationMs;
        accumulatedRepairAttempts += aiResult.usage.repairAttempts;

        if (this.budgetTracker) {
          try {
            await this.budgetTracker.recordCost(
              aiResult.usage.estimatedCostUsd,
              undefined,
              installationId,
            );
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

        allAiFindings.push(...aiResult.findings);
        if (aiResult.summary.trim().length > 0) {
          chunkSummaries.push(aiResult.summary.trim());
        }
        if (aiResult.abstained) {
          abstainedAny = true;
          abstentionReason = abstentionReason ?? aiResult.abstentionReason;
        }

        const truncatedSet = new Set(builtPrompt.truncatedFilePaths);
        remainingFiles = remainingFiles.filter((f) => truncatedSet.has(f.path));
      } catch (error) {
        if (isAppError(error) && typeof error.metadata?.['estimatedCostUsd'] === 'number') {
          const spentCost = error.metadata['estimatedCostUsd'];
          accumulatedCostUsd = Number((accumulatedCostUsd + spentCost).toFixed(8));
          this.metrics?.emit([{ name: 'AiEstimatedCostUsd', value: spentCost, unit: 'None' }]);
          if (this.budgetTracker) {
            try {
              await this.budgetTracker.recordCost(spentCost, undefined, installationId);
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
            model_calls_made: modelCallsMade,
            static_findings_count: staticResult.findings.length,
          });

          encounteredAiFallbackError = aiStatus;
          break;
        }

        throw error;
      }
    }

    const truncatedFilePaths = remainingFiles.map((f) => f.path);
    if (truncatedFilePaths.length > 0 && !encounteredAiFallbackError) {
      appendUniqueReason(partialReasons, 'prompt_context_truncated');
    }

    if (encounteredAiFallbackError !== null && modelCallsMade === 0) {
      return {
        status: 'partial',
        aiStatus: encounteredAiFallbackError,
        promptVersion: lastPromptVersion,
        summary:
          'AI analysis could not complete; deterministic static analysis findings were preserved.',
        staticResult,
        staticFindings: staticResult.findings,
        aiFindings: [],
        candidateFindings: staticResult.findings,
        usage: null,
        partialReasons,
        truncatedFilePaths,
        abstained: false,
        abstentionReason: null,
        scannerDurationMs,
        aiDurationMs: 0,
      };
    }

    const aggregatedUsage: ReviewUsageMetrics = {
      provider: lastProvider,
      model: lastModel,
      promptVersion: lastPromptVersion,
      inputTokens: accumulatedInputTokens,
      outputTokens: accumulatedOutputTokens,
      totalTokens: accumulatedTotalTokens,
      estimatedCostUsd: accumulatedCostUsd,
      durationMs: accumulatedDurationMs,
      repairAttempts: accumulatedRepairAttempts,
      modelCalls: modelCallsMade,
    };

    if (maxEstimatedCostUsd !== undefined && accumulatedCostUsd > maxEstimatedCostUsd) {
      this.logger?.warn('AI review estimated cost exceeded configured threshold', {
        review_id: input.reviewId,
        correlation_id: input.correlationId,
        provider: aggregatedUsage.provider,
        model: aggregatedUsage.model,
        prompt_version: lastPromptVersion,
        estimated_cost_usd: accumulatedCostUsd,
        max_estimated_cost_usd: maxEstimatedCostUsd,
      });
    }

    this.logger?.info('AI review orchestration completed', {
      review_id: input.reviewId,
      correlation_id: input.correlationId,
      provider: aggregatedUsage.provider,
      model: aggregatedUsage.model,
      prompt_version: lastPromptVersion,
      model_calls: modelCallsMade,
      input_tokens: aggregatedUsage.inputTokens,
      output_tokens: aggregatedUsage.outputTokens,
      estimated_cost_usd: aggregatedUsage.estimatedCostUsd,
      static_findings_count: staticResult.findings.length,
      ai_findings_count: allAiFindings.length,
      truncated_files_count: truncatedFilePaths.length,
      abstained: abstainedAny,
    });

    const candidateFindings = [...staticResult.findings, ...allAiFindings];
    const aiStatus: AiExecutionStatus =
      encounteredAiFallbackError ?? (abstainedAny ? 'abstained' : 'completed');
    const isPartial =
      input.context.isPartial ||
      partialReasons.length > 0 ||
      abstainedAny ||
      encounteredAiFallbackError !== null;
    const summary =
      chunkSummaries.length <= 1
        ? (chunkSummaries[0] ?? 'AI review completed with no summary.')
        : chunkSummaries.join(' ').slice(0, 2000);

    return {
      status: isPartial ? 'partial' : 'completed',
      aiStatus,
      promptVersion: lastPromptVersion,
      summary,
      staticResult,
      staticFindings: staticResult.findings,
      aiFindings: allAiFindings,
      candidateFindings,
      usage: aggregatedUsage,
      partialReasons,
      truncatedFilePaths,
      abstained: abstainedAny,
      abstentionReason,
      scannerDurationMs,
      aiDurationMs: accumulatedDurationMs,
    };
  }
}
