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
  readonly routeToDlq?: boolean | undefined;
  readonly errorCode: string;
  readonly delaySeconds?: number | undefined;
}

const DEFAULT_BASE_DELAY_SECONDS = 15;
const DEFAULT_MAX_DELAY_SECONDS = 900;

const TRANSIENT_INFRA_ERROR_NAMES = new Set([
  'ThrottlingException',
  'ProvisionedThroughputExceededException',
  'RequestLimitExceeded',
  'InternalServerError',
  'ServiceUnavailable',
  'ServiceUnavailableException',
  'TransactionConflictException',
  'TimeoutError',
  'NetworkingError',
]);

/**
 * Detects transient non-AppError AWS SDK or network errors (e.g., DynamoDB throttling, 5xx).
 */
export function isTransientInfrastructureError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }

  const err = error as {
    name?: unknown;
    code?: unknown;
    $retryable?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };

  if (typeof err.name === 'string' && TRANSIENT_INFRA_ERROR_NAMES.has(err.name)) {
    return true;
  }

  if (
    typeof err.code === 'string' &&
    (err.code === 'ETIMEDOUT' ||
      err.code === 'ECONNRESET' ||
      err.code === 'EAI_AGAIN' ||
      err.code === 'EPIPE')
  ) {
    return true;
  }

  if (err.$retryable !== undefined && err.$retryable !== null) {
    return true;
  }

  const httpStatus = err.$metadata?.httpStatusCode;
  if (typeof httpStatus === 'number' && (httpStatus === 429 || httpStatus >= 500)) {
    return true;
  }

  return false;
}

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
    if (isTransientInfrastructureError(error)) {
      if (options.attempt < options.maxAttempts) {
        return {
          nextState: 'FAILED_RETRYABLE',
          shouldRetry: true,
          errorCode: 'TRANSIENT_INFRA_ERROR',
          delaySeconds: computeRetryDelaySeconds({
            attempt: options.attempt,
            baseDelaySeconds: options.baseDelaySeconds,
            maxDelaySeconds: options.maxDelaySeconds,
            random: options.random,
          }),
        };
      }
      return {
        nextState: 'FAILED_PERMANENT',
        shouldRetry: false,
        routeToDlq: true,
        errorCode: 'TRANSIENT_INFRA_ERROR',
      };
    }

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

  if (isRetryableError(error)) {
    if (options.attempt < options.maxAttempts) {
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

    // Return routeToDlq: true so SQS retries once more past maxReceiveCount and routes to DLQ.
    return {
      nextState: 'FAILED_PERMANENT',
      shouldRetry: false,
      routeToDlq: true,
      errorCode: error.code,
    };
  }

  return {
    nextState: 'FAILED_PERMANENT',
    shouldRetry: false,
    errorCode: error.code,
  };
}
