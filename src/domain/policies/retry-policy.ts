import { isAppError, isRetryableError } from '../../shared/errors.js';
import type { ReviewJobState } from '../review/types.js';

export interface RetryDelayOptions {
  readonly attempt: number;
  readonly baseDelaySeconds?: number | undefined;
  readonly maxDelaySeconds?: number | undefined;
  readonly retryAfterSeconds?: number | undefined;
  readonly random?: (() => number) | undefined;
}

export interface FailureClassificationOptions {
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly baseDelaySeconds?: number | undefined;
  readonly maxDelaySeconds?: number | undefined;
  readonly random?: (() => number) | undefined;
}

export interface RetryDecision {
  readonly nextState: Extract<
    ReviewJobState,
    'FAILED_RETRYABLE' | 'FAILED_PERMANENT' | 'SUPERSEDED' | 'CANCELLED' | 'PARTIAL'
  >;
  readonly shouldRetry: boolean;
  readonly errorCode: string;
  readonly delaySeconds?: number | undefined;
}

const DEFAULT_BASE_DELAY_SECONDS = 15;
const DEFAULT_MAX_DELAY_SECONDS = 900;

/**
 * Computes jittered exponential backoff delay in seconds, honoring explicit Retry-After hints.
 */
export function computeRetryDelaySeconds(options: RetryDelayOptions): number {
  const maxDelay = options.maxDelaySeconds ?? DEFAULT_MAX_DELAY_SECONDS;
  if (options.retryAfterSeconds !== undefined && options.retryAfterSeconds > 0) {
    return Math.min(Math.ceil(options.retryAfterSeconds), maxDelay);
  }

  const baseDelay = options.baseDelaySeconds ?? DEFAULT_BASE_DELAY_SECONDS;
  const exponent = Math.max(0, options.attempt - 1);
  const exponential = Math.min(baseDelay * 2 ** exponent, maxDelay);
  const jitterFraction = Math.min(1, Math.max(0, (options.random ?? Math.random)()));
  const jitter = Math.floor(exponential * 0.25 * jitterFraction);

  return Math.min(exponential + jitter, maxDelay);
}

/**
 * Classifies worker processing errors into state machine outcomes and bounded retry decisions.
 */
export function classifyWorkerFailure(
  error: unknown,
  options: FailureClassificationOptions,
): RetryDecision {
  if (!isAppError(error)) {
    return {
      nextState: 'FAILED_PERMANENT',
      shouldRetry: false,
      errorCode: 'INTERNAL_ERROR',
    };
  }

  if (error.code === 'PR_SUPERSEDED') {
    return {
      nextState: 'SUPERSEDED',
      shouldRetry: false,
      errorCode: error.code,
    };
  }

  if (error.code === 'INSTALLATION_INACTIVE') {
    return {
      nextState: 'CANCELLED',
      shouldRetry: false,
      errorCode: error.code,
    };
  }

  if (error.code === 'BUDGET_EXCEEDED') {
    return {
      nextState: 'PARTIAL',
      shouldRetry: false,
      errorCode: error.code,
    };
  }

  if (isRetryableError(error) && options.attempt < options.maxAttempts) {
    return {
      nextState: 'FAILED_RETRYABLE',
      shouldRetry: true,
      errorCode: error.code,
      delaySeconds: computeRetryDelaySeconds({
        attempt: options.attempt,
        baseDelaySeconds: options.baseDelaySeconds,
        maxDelaySeconds: options.maxDelaySeconds,
        retryAfterSeconds: error.retryAfterSeconds,
        random: options.random,
      }),
    };
  }

  return {
    nextState: 'FAILED_PERMANENT',
    shouldRetry: false,
    errorCode: error.code,
  };
}
