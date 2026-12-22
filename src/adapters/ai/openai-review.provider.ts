import { neutralizeTrustBoundaryTags } from '../../application/review-orchestrator/prompt-builder.js';
import type { OpenAiApiKeyProvider } from '../secrets/secrets-manager-openai-key.provider.js';
import type {
  ReviewAnalysisInput,
  ReviewAnalysisResult,
  ReviewProvider,
} from '../../application/review-orchestrator/review-provider.port.js';
import { isTransientInfrastructureError } from '../../domain/policies/retry-policy.js';
import {
  AiReviewOutputSchema,
  OPENAI_REVIEW_OUTPUT_JSON_SCHEMA,
  normalizeAiFindingToCandidate,
} from '../../schemas/ai-review.schema.js';
import { AppError } from '../../shared/errors.js';
import type { Logger } from '../../shared/logger.js';
import { redactCodeSnippet } from '../../shared/redaction.js';

export const DEFAULT_OPENAI_MODEL = 'gpt-4.1-mini';
export const DEFAULT_OPENAI_BASE_URL = 'https://api.openai.com/v1';
export const DEFAULT_OPENAI_TIMEOUT_MS = 25_000;
export const DEFAULT_OPENAI_TOTAL_DEADLINE_MS = 75_000;
const MIN_REMAINING_BUDGET_MS = 5_000;
const DEFAULT_MAX_REPAIR_ATTEMPTS = 1;
const MIN_RETRY_AFTER_SECONDS = 1;
const MAX_RETRY_AFTER_SECONDS = 300;

export interface ModelPricingRate {
  readonly inputPerMillionUsd: number;
  readonly outputPerMillionUsd: number;
}

export const DEFAULT_MODEL_PRICING: Readonly<Record<string, ModelPricingRate>> = Object.freeze({
  'gpt-4.1-mini': { inputPerMillionUsd: 0.4, outputPerMillionUsd: 1.6 },
  'gpt-4.1': { inputPerMillionUsd: 2.0, outputPerMillionUsd: 8.0 },
  'gpt-4o-mini': { inputPerMillionUsd: 0.15, outputPerMillionUsd: 0.6 },
  'gpt-4o': { inputPerMillionUsd: 2.5, outputPerMillionUsd: 10.0 },
  'o4-mini': { inputPerMillionUsd: 1.1, outputPerMillionUsd: 4.4 },
});

export interface OpenAIReviewProviderOptions {
  readonly apiKeyProvider: OpenAiApiKeyProvider;
  readonly model?: string | undefined;
  readonly baseUrl?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly totalDeadlineMs?: number | undefined;
  readonly maxRepairAttempts?: number | undefined;
  readonly maxTransientRetries?: number | undefined;
  readonly sleepFn?: ((ms: number) => Promise<void>) | undefined;
  readonly pricingOverrides?: Readonly<Record<string, ModelPricingRate>> | undefined;
  readonly fetchFn?: typeof fetch | undefined;
  readonly now?: (() => number) | undefined;
  readonly logger?: Logger | undefined;
}

interface ParsedOpenAiResponse {
  readonly status: string | undefined;
  readonly refusalText: string | undefined;
  readonly outputText: string | undefined;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

function validateBaseUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('OpenAI baseUrl must be a valid URL.');
  }

  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');

  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw new Error('OpenAI baseUrl must use https:// (or localhost http:// for tests).');
  }

  return rawUrl.replace(/\/+$/, '');
}

/**
 * Estimates USD cost for input and output tokens using configured pricing rates.
 */
export function estimateModelCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number,
  pricingOverrides?: Readonly<Record<string, ModelPricingRate>>,
): number {
  const rate =
    pricingOverrides?.[model] ??
    DEFAULT_MODEL_PRICING[model] ??
    DEFAULT_MODEL_PRICING[DEFAULT_OPENAI_MODEL];
  if (!rate) {
    return 0;
  }

  const inputCost = (Math.max(0, inputTokens) / 1_000_000) * rate.inputPerMillionUsd;
  const outputCost = (Math.max(0, outputTokens) / 1_000_000) * rate.outputPerMillionUsd;
  return Number((inputCost + outputCost).toFixed(8));
}

function parseRetryAfterSeconds(headerValue: string | null, nowMs: number): number | undefined {
  if (!headerValue || headerValue.trim().length === 0) {
    return undefined;
  }

  const trimmed = headerValue.trim();
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric)) {
    return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(MIN_RETRY_AFTER_SECONDS, Math.ceil(numeric)));
  }

  const targetMs = Date.parse(trimmed);
  if (Number.isFinite(targetMs)) {
    const diffSeconds = Math.ceil((targetMs - nowMs) / 1000);
    return Math.min(MAX_RETRY_AFTER_SECONDS, Math.max(MIN_RETRY_AFTER_SECONDS, diffSeconds));
  }

  return undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function parseResponsesPayload(raw: unknown): ParsedOpenAiResponse {
  const root = asRecord(raw);
  if (!root) {
    return {
      status: undefined,
      refusalText: undefined,
      outputText: undefined,
      inputTokens: 0,
      outputTokens: 0,
    };
  }

  const usage = asRecord(root['usage']);
  const inputTokens =
    usage && typeof usage['input_tokens'] === 'number' && Number.isFinite(usage['input_tokens'])
      ? usage['input_tokens']
      : 0;
  const outputTokens =
    usage && typeof usage['output_tokens'] === 'number' && Number.isFinite(usage['output_tokens'])
      ? usage['output_tokens']
      : 0;

  let refusalText: string | undefined;
  const outputTextParts: string[] = [];

  const outputItems = Array.isArray(root['output']) ? root['output'] : [];
  for (const item of outputItems) {
    const itemRecord = asRecord(item);
    const contentItems =
      itemRecord && Array.isArray(itemRecord['content']) ? itemRecord['content'] : [];
    for (const content of contentItems) {
      const contentRecord = asRecord(content);
      if (!contentRecord) {
        continue;
      }
      if (
        contentRecord['type'] === 'refusal' &&
        typeof contentRecord['refusal'] === 'string' &&
        refusalText === undefined
      ) {
        refusalText = contentRecord['refusal'];
      }
      if (contentRecord['type'] === 'output_text' && typeof contentRecord['text'] === 'string') {
        outputTextParts.push(contentRecord['text']);
      }
    }
  }

  const contentOutputText = outputTextParts.length > 0 ? outputTextParts.join('') : undefined;
  const topOutputText =
    typeof root['output_text'] === 'string' && root['output_text'].length > 0
      ? root['output_text']
      : undefined;

  return {
    status: typeof root['status'] === 'string' ? root['status'] : undefined,
    refusalText,
    outputText: topOutputText ?? contentOutputText,
    inputTokens,
    outputTokens,
  };
}

/**
 * OpenAI Responses API adapter producing strictly validated AI review findings.
 */
export class OpenAIReviewProvider implements ReviewProvider {
  readonly providerName = 'openai';

  private readonly apiKeyProvider: OpenAiApiKeyProvider;
  private readonly model: string;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly totalDeadlineMs: number;
  private readonly maxRepairAttempts: number;
  private readonly maxTransientRetries: number;
  private readonly sleepFn: (ms: number) => Promise<void>;
  private readonly pricingOverrides: Readonly<Record<string, ModelPricingRate>> | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly now: () => number;
  private readonly logger: Logger | undefined;

  constructor(options: OpenAIReviewProviderOptions) {
    this.apiKeyProvider = options.apiKeyProvider;
    this.model = options.model?.trim() || DEFAULT_OPENAI_MODEL;
    this.baseUrl = validateBaseUrl(options.baseUrl?.trim() || DEFAULT_OPENAI_BASE_URL);
    this.timeoutMs = options.timeoutMs ?? DEFAULT_OPENAI_TIMEOUT_MS;
    this.totalDeadlineMs = options.totalDeadlineMs ?? DEFAULT_OPENAI_TOTAL_DEADLINE_MS;
    this.maxRepairAttempts = options.maxRepairAttempts ?? DEFAULT_MAX_REPAIR_ATTEMPTS;
    this.maxTransientRetries = options.maxTransientRetries ?? 1;
    this.sleepFn =
      options.sleepFn ?? ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.pricingOverrides = options.pricingOverrides;
    this.fetchFn = options.fetchFn ?? fetch;
    this.now = options.now ?? (() => Date.now());
    this.logger = options.logger;
  }

  private async callResponsesApiWithRetry(params: {
    apiKey: string;
    correlationId: string;
    instructions: string;
    inputPrompt: string;
    maxOutputTokens: number;
    timeoutMs: number;
    deadlineMs: number;
  }): Promise<ParsedOpenAiResponse> {
    let attempt = 0;
    for (;;) {
      const remainingMs = params.deadlineMs - this.now();
      const attemptTimeoutMs = Math.max(1_000, Math.min(params.timeoutMs, remainingMs));
      try {
        return await this.callResponsesApi({
          apiKey: params.apiKey,
          correlationId: params.correlationId,
          instructions: params.instructions,
          inputPrompt: params.inputPrompt,
          maxOutputTokens: params.maxOutputTokens,
          timeoutMs: attemptTimeoutMs,
        });
      } catch (error) {
        const isTransient =
          error instanceof AppError &&
          error.code === 'AI_PROVIDER_UNAVAILABLE' &&
          error.retryClass === 'retryable';
        const hasTimeBudget = params.deadlineMs - this.now() >= MIN_REMAINING_BUDGET_MS;
        if (!isTransient || attempt >= this.maxTransientRetries || !hasTimeBudget) {
          throw error;
        }
        attempt += 1;
        const backoffMs = 250 * 2 ** (attempt - 1);
        await this.sleepFn(backoffMs);
      }
    }
  }

  private async callResponsesApi(params: {
    apiKey: string;
    correlationId: string;
    instructions: string;
    inputPrompt: string;
    maxOutputTokens: number;
    timeoutMs: number;
  }): Promise<ParsedOpenAiResponse> {
    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}/responses`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${params.apiKey}`,
          'Content-Type': 'application/json',
          'X-Client-Request-Id': params.correlationId,
        },
        body: JSON.stringify({
          model: this.model,
          instructions: params.instructions,
          input: params.inputPrompt,
          max_output_tokens: params.maxOutputTokens,
          store: false,
          tools: [],
          tool_choice: 'none',
          text: {
            format: {
              type: 'json_schema',
              name: 'pr_code_review_output',
              strict: true,
              schema: OPENAI_REVIEW_OUTPUT_JSON_SCHEMA,
            },
          },
        }),
        signal: AbortSignal.timeout(params.timeoutMs),
      });
    } catch (error) {
      throw new AppError({
        code: 'AI_PROVIDER_UNAVAILABLE',
        retryClass: 'retryable',
        message: 'OpenAI request failed due to network error or timeout.',
        cause: error,
      });
    }

    if (response.status === 429) {
      const retryAfterSeconds = parseRetryAfterSeconds(
        response.headers.get('retry-after'),
        this.now(),
      );
      throw new AppError({
        code: 'AI_PROVIDER_RATE_LIMITED',
        retryClass: 'delayed_retry',
        statusCode: 429,
        retryAfterSeconds,
        message: 'OpenAI API rate limit reached.',
      });
    }

    if (response.status >= 500) {
      throw new AppError({
        code: 'AI_PROVIDER_UNAVAILABLE',
        retryClass: 'retryable',
        statusCode: response.status,
        message: `OpenAI API returned transient server error (${String(response.status)}).`,
      });
    }

    if (!response.ok) {
      throw new AppError({
        code: 'AI_PROVIDER_UNAVAILABLE',
        retryClass: 'permanent',
        statusCode: response.status,
        message: `OpenAI API rejected request with HTTP ${String(response.status)}.`,
      });
    }

    let rawJson: unknown;
    try {
      rawJson = await response.json();
    } catch (error) {
      if (
        error instanceof Error &&
        (error.name === 'AbortError' || error.name === 'TimeoutError')
      ) {
        throw new AppError({
          code: 'AI_PROVIDER_UNAVAILABLE',
          retryClass: 'retryable',
          message: 'OpenAI request timed out while reading response body.',
          cause: error,
        });
      }
      throw new AppError({
        code: 'AI_OUTPUT_INVALID',
        message: 'OpenAI response HTTP body was not valid JSON.',
        cause: error,
      });
    }

    const parsed = parseResponsesPayload(rawJson);
    if (parsed.status === 'failed' || parsed.status === 'cancelled') {
      throw new AppError({
        code: 'AI_PROVIDER_UNAVAILABLE',
        retryClass: 'retryable',
        message: `OpenAI response ended with status "${parsed.status}".`,
        metadata: {
          inputTokens: parsed.inputTokens,
          outputTokens: parsed.outputTokens,
          estimatedCostUsd: estimateModelCostUsd(
            this.model,
            parsed.inputTokens,
            parsed.outputTokens,
            this.pricingOverrides,
          ),
        },
      });
    }
    return parsed;
  }

  private validateStructuredText(
    parsed: ParsedOpenAiResponse,
  ):
    | { ok: true; output: ReturnType<typeof AiReviewOutputSchema.parse> }
    | { ok: false; reason: string } {
    if (parsed.status === 'incomplete') {
      return { ok: false, reason: 'Model response status was incomplete.' };
    }

    if (!parsed.outputText || parsed.outputText.trim().length === 0) {
      return { ok: false, reason: 'Model response did not contain output text.' };
    }

    let jsonBody: unknown;
    try {
      jsonBody = JSON.parse(parsed.outputText);
    } catch {
      return { ok: false, reason: 'Model output_text was not valid JSON.' };
    }

    const zodResult = AiReviewOutputSchema.safeParse(jsonBody);
    if (!zodResult.success) {
      const summary = zodResult.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || 'root'}: ${issue.message}`)
        .join('; ');
      return { ok: false, reason: `Schema validation failed: ${summary}` };
    }

    return { ok: true, output: zodResult.data };
  }

  private buildRefusalResult(params: {
    input: ReviewAnalysisInput;
    refusalText: string;
    totalInputTokens: number;
    totalOutputTokens: number;
    repairAttempts: number;
    startMs: number;
  }): ReviewAnalysisResult {
    const durationMs = Math.max(0, this.now() - params.startMs);
    const estimatedCostUsd = estimateModelCostUsd(
      this.model,
      params.totalInputTokens,
      params.totalOutputTokens,
      this.pricingOverrides,
    );
    const sanitizedRefusal = redactCodeSnippet(params.refusalText).slice(0, 500);

    this.logger?.warn('OpenAI review request produced refusal response', {
      review_id: params.input.reviewId,
      correlation_id: params.input.correlationId,
      provider: this.providerName,
      model: this.model,
      prompt_version: params.input.promptVersion,
      input_tokens: params.totalInputTokens,
      output_tokens: params.totalOutputTokens,
      estimated_cost_usd: estimatedCostUsd,
      duration_ms: durationMs,
      repair_attempts: params.repairAttempts,
      abstained: true,
    });

    return {
      summary: 'AI review abstained due to model refusal.',
      abstained: true,
      abstentionReason: 'Model refused to review the supplied content.',
      refusalReason: sanitizedRefusal,
      findings: [],
      usage: {
        provider: this.providerName,
        model: this.model,
        promptVersion: params.input.promptVersion,
        inputTokens: params.totalInputTokens,
        outputTokens: params.totalOutputTokens,
        totalTokens: params.totalInputTokens + params.totalOutputTokens,
        estimatedCostUsd,
        durationMs,
        repairAttempts: params.repairAttempts,
      },
    };
  }

  readonly analyze = async (input: ReviewAnalysisInput): Promise<ReviewAnalysisResult> => {
    const startMs = this.now();
    let apiKey: string;
    try {
      apiKey = await this.apiKeyProvider.getApiKey();
    } catch (error) {
      if (error instanceof AppError) {
        throw error;
      }
      throw new AppError({
        code: 'AI_PROVIDER_UNAVAILABLE',
        retryClass: isTransientInfrastructureError(error) ? 'retryable' : 'permanent',
        message: 'Failed to retrieve OpenAI API key from secrets store.',
        cause: error,
      });
    }
    const effectiveTimeoutMs = input.timeoutMs ?? this.timeoutMs;
    const deadlineMs = startMs + this.totalDeadlineMs;

    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let repairAttempts = 0;

    let current = await this.callResponsesApiWithRetry({
      apiKey,
      correlationId: input.correlationId,
      instructions: input.systemPrompt,
      inputPrompt: input.userPrompt,
      maxOutputTokens: input.maxOutputTokens,
      timeoutMs: effectiveTimeoutMs,
      deadlineMs,
    });

    totalInputTokens += current.inputTokens;
    totalOutputTokens += current.outputTokens;

    if (current.refusalText !== undefined) {
      return this.buildRefusalResult({
        input,
        refusalText: current.refusalText,
        totalInputTokens,
        totalOutputTokens,
        repairAttempts,
        startMs,
      });
    }

    let validation = this.validateStructuredText(current);

    while (
      !validation.ok &&
      repairAttempts < this.maxRepairAttempts &&
      deadlineMs - this.now() >= MIN_REMAINING_BUDGET_MS
    ) {
      repairAttempts += 1;
      const priorOutputSnippet = current.outputText
        ? neutralizeTrustBoundaryTags(redactCodeSnippet(current.outputText)).slice(0, 6_000)
        : '(empty output)';
      const maxPromptChars = 64_000;
      let boundedUserPrompt = input.userPrompt;
      if (boundedUserPrompt.length > maxPromptChars) {
        const closingTag = '</untrusted_pr_data>';
        const closeIndex = boundedUserPrompt.lastIndexOf(closingTag);
        if (closeIndex !== -1) {
          const innerLimit = Math.max(0, maxPromptChars - closingTag.length - 40);
          boundedUserPrompt = `${boundedUserPrompt.slice(0, Math.min(closeIndex, innerLimit))}\n...[truncated for repair]\n${closingTag}`;
        } else {
          boundedUserPrompt = `${boundedUserPrompt.slice(0, maxPromptChars)}\n...[truncated for repair]`;
        }
      }
      const repairPrompt = [
        boundedUserPrompt,
        '',
        '---',
        'REPAIR TASK (stateless retry):',
        'Your previous response failed JSON/schema validation.',
        `Validation error: ${validation.reason}`,
        '<previous_invalid_output>',
        priorOutputSnippet,
        '</previous_invalid_output>',
        'Return strictly valid JSON conforming to the provided schema. If evidence is insufficient, set abstained to true and findings to [].',
      ].join('\n');

      try {
        current = await this.callResponsesApiWithRetry({
          apiKey,
          correlationId: input.correlationId,
          instructions: input.systemPrompt,
          inputPrompt: repairPrompt,
          maxOutputTokens: input.maxOutputTokens,
          timeoutMs: effectiveTimeoutMs,
          deadlineMs,
        });
      } catch (repairError) {
        const accumulatedCostUsd = estimateModelCostUsd(
          this.model,
          totalInputTokens,
          totalOutputTokens,
          this.pricingOverrides,
        );
        if (repairError instanceof AppError) {
          throw new AppError({
            code: repairError.code,
            retryClass: repairError.retryClass,
            statusCode: repairError.statusCode,
            retryAfterSeconds: repairError.retryAfterSeconds,
            message: repairError.message,
            cause: repairError,
            metadata: {
              ...(repairError.metadata ?? {}),
              repairAttempts,
              inputTokens: totalInputTokens,
              outputTokens: totalOutputTokens,
              estimatedCostUsd: accumulatedCostUsd,
            },
          });
        }
        throw repairError;
      }

      totalInputTokens += current.inputTokens;
      totalOutputTokens += current.outputTokens;

      if (current.refusalText !== undefined) {
        break;
      }

      validation = this.validateStructuredText(current);
    }

    if (current.refusalText !== undefined) {
      return this.buildRefusalResult({
        input,
        refusalText: current.refusalText,
        totalInputTokens,
        totalOutputTokens,
        repairAttempts,
        startMs,
      });
    }

    if (!validation.ok) {
      const wastedCostUsd = estimateModelCostUsd(
        this.model,
        totalInputTokens,
        totalOutputTokens,
        this.pricingOverrides,
      );
      throw new AppError({
        code: 'AI_OUTPUT_INVALID',
        message: validation.reason,
        metadata: {
          repairAttempts,
          model: this.model,
          inputTokens: totalInputTokens,
          outputTokens: totalOutputTokens,
          estimatedCostUsd: wastedCostUsd,
        },
      });
    }

    const findings = validation.output.findings.map((rawFinding) =>
      normalizeAiFindingToCandidate(rawFinding),
    );
    const durationMs = Math.max(0, this.now() - startMs);
    const estimatedCostUsd = estimateModelCostUsd(
      this.model,
      totalInputTokens,
      totalOutputTokens,
      this.pricingOverrides,
    );

    this.logger?.info('OpenAI review completed', {
      review_id: input.reviewId,
      correlation_id: input.correlationId,
      provider: this.providerName,
      model: this.model,
      prompt_version: input.promptVersion,
      input_tokens: totalInputTokens,
      output_tokens: totalOutputTokens,
      estimated_cost_usd: estimatedCostUsd,
      duration_ms: durationMs,
      repair_attempts: repairAttempts,
      findings_count: findings.length,
      abstained: validation.output.abstained,
    });

    return {
      summary: redactCodeSnippet(validation.output.summary).slice(0, 2000),
      abstained: validation.output.abstained,
      abstentionReason: validation.output.abstention_reason
        ? redactCodeSnippet(validation.output.abstention_reason).slice(0, 500)
        : null,
      findings,
      usage: {
        provider: this.providerName,
        model: this.model,
        promptVersion: input.promptVersion,
        inputTokens: totalInputTokens,
        outputTokens: totalOutputTokens,
        totalTokens: totalInputTokens + totalOutputTokens,
        estimatedCostUsd,
        durationMs,
        repairAttempts,
      },
    };
  };
}
