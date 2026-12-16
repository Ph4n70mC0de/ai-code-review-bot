/**
 * Stable internal error codes matching Section 12.3 of the implementation plan.
 */
export type ErrorCode =
  | 'WEBHOOK_SIGNATURE_INVALID'
  | 'EVENT_UNSUPPORTED'
  | 'INSTALLATION_INACTIVE'
  | 'GITHUB_PERMISSION_DENIED'
  | 'GITHUB_RATE_LIMITED'
  | 'GITHUB_TRANSIENT_ERROR'
  | 'PR_CONTEXT_UNAVAILABLE'
  | 'PR_SUPERSEDED'
  | 'AI_PROVIDER_RATE_LIMITED'
  | 'AI_PROVIDER_UNAVAILABLE'
  | 'AI_OUTPUT_INVALID'
  | 'SCANNER_FAILURE'
  | 'PUBLICATION_FAILED'
  | 'BUDGET_EXCEEDED';

/**
 * Retry handling classification for internal errors.
 */
export type RetryClass =
  | 'permanent'
  | 'retryable'
  | 'delayed_retry'
  | 'limited_repair'
  | 'terminal_superseded'
  | 'terminal_budget';

/**
 * Mapping from every stable ErrorCode to its default RetryClass.
 */
export const ERROR_RETRY_CLASS: Readonly<Record<ErrorCode, RetryClass>> = {
  WEBHOOK_SIGNATURE_INVALID: 'permanent',
  EVENT_UNSUPPORTED: 'permanent',
  INSTALLATION_INACTIVE: 'permanent',
  GITHUB_PERMISSION_DENIED: 'permanent',
  GITHUB_RATE_LIMITED: 'delayed_retry',
  GITHUB_TRANSIENT_ERROR: 'retryable',
  PR_CONTEXT_UNAVAILABLE: 'permanent',
  PR_SUPERSEDED: 'terminal_superseded',
  AI_PROVIDER_RATE_LIMITED: 'delayed_retry',
  AI_PROVIDER_UNAVAILABLE: 'retryable',
  AI_OUTPUT_INVALID: 'limited_repair',
  SCANNER_FAILURE: 'retryable',
  PUBLICATION_FAILED: 'retryable',
  BUDGET_EXCEEDED: 'terminal_budget',
};

export interface AppErrorOptions {
  code: ErrorCode;
  message: string;
  retryClass?: RetryClass | undefined;
  statusCode?: number | undefined;
  retryAfterSeconds?: number | undefined;
  metadata?: Record<string, unknown> | undefined;
  cause?: unknown;
}

export interface ExternalErrorPayload {
  code: string;
  message: string;
}

/**
 * Domain/application error carrying a stable error code and retry classification.
 */
export class AppError extends Error {
  readonly code: ErrorCode;
  readonly retryClass: RetryClass;
  readonly statusCode: number | undefined;
  readonly retryAfterSeconds: number | undefined;
  readonly metadata: Readonly<Record<string, unknown>> | undefined;

  constructor(options: AppErrorOptions) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AppError';
    this.code = options.code;
    this.retryClass = options.retryClass ?? ERROR_RETRY_CLASS[options.code];
    this.statusCode = options.statusCode;
    this.retryAfterSeconds = options.retryAfterSeconds;
    this.metadata = options.metadata;
  }
}

/**
 * Type guard for AppError instances.
 */
export function isAppError(error: unknown): error is AppError {
  return error instanceof AppError;
}

/**
 * Determines whether an error should be retried automatically by queue/provider logic.
 */
export function isRetryableError(error: unknown): boolean {
  if (!isAppError(error)) {
    return false;
  }
  return error.retryClass === 'retryable' || error.retryClass === 'delayed_retry';
}

/**
 * Produces a safe external error response stripped of stack traces and internal metadata.
 */
export function toExternalErrorPayload(error: unknown): ExternalErrorPayload {
  if (isAppError(error)) {
    return {
      code: error.code,
      message: error.message,
    };
  }
  return {
    code: 'INTERNAL_ERROR',
    message: 'An unexpected internal error occurred.',
  };
}
