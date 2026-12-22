import { AppError, isAppError } from '../../shared/errors.js';

interface GitHubErrorLike {
  readonly status?: number | undefined;
  readonly code?: string | undefined;
  readonly message?: string | undefined;
  readonly response?: {
    readonly headers?: Readonly<Record<string, string | number | undefined>> | undefined;
  };
}

function readHeader(
  headers: Readonly<Record<string, string | number | undefined>> | undefined,
  name: string,
): string | undefined {
  if (!headers) {
    return undefined;
  }
  const target = name.toLowerCase();
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === target && val !== undefined) {
      return String(val);
    }
  }
  return undefined;
}

function computeRetryAfterSeconds(
  headers: Readonly<Record<string, string | number | undefined>> | undefined,
  nowMs: number,
  defaultSeconds = 60,
): number {
  const retryAfterRaw = readHeader(headers, 'retry-after');
  if (retryAfterRaw !== undefined) {
    const trimmed = retryAfterRaw.trim();
    if (trimmed.length > 0) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return Math.max(1, Math.ceil(parsed));
      }
      const targetMs = Date.parse(trimmed);
      if (Number.isFinite(targetMs)) {
        return Math.max(1, Math.ceil((targetMs - nowMs) / 1000));
      }
    }
  }

  const resetRaw = readHeader(headers, 'x-ratelimit-reset');
  if (resetRaw !== undefined) {
    const resetEpochSec = Number(resetRaw);
    if (Number.isFinite(resetEpochSec)) {
      const diffSec = Math.ceil(resetEpochSec - nowMs / 1000);
      if (diffSec > 0) {
        return diffSec;
      }
    }
  }

  return defaultSeconds;
}

/**
 * Translates Octokit/GitHub HTTP & network errors into stable internal AppError classifications.
 */
export function mapGitHubError(error: unknown, nowMs: number = Date.now()): AppError {
  if (isAppError(error)) {
    return error;
  }

  const err = (typeof error === 'object' && error !== null ? error : {}) as GitHubErrorLike;
  const status = err.status;
  const message = err.message ?? 'GitHub API request failed.';
  const headers = err.response?.headers;

  if (status === 429) {
    return new AppError({
      code: 'GITHUB_RATE_LIMITED',
      message: 'GitHub API rate limit exceeded.',
      statusCode: 429,
      retryAfterSeconds: computeRetryAfterSeconds(headers, nowMs),
      cause: error,
    });
  }

  if (status === 403) {
    const remaining = readHeader(headers, 'x-ratelimit-remaining');
    const retryAfter = readHeader(headers, 'retry-after');
    const isRateLimit =
      remaining === '0' ||
      retryAfter !== undefined ||
      /rate limit|abuse detection|secondary rate/i.test(message);

    if (isRateLimit) {
      return new AppError({
        code: 'GITHUB_RATE_LIMITED',
        message: 'GitHub API rate limit exceeded.',
        statusCode: 403,
        retryAfterSeconds: computeRetryAfterSeconds(headers, nowMs),
        cause: error,
      });
    }

    return new AppError({
      code: 'GITHUB_PERMISSION_DENIED',
      message: 'GitHub App lacks required repository permissions.',
      statusCode: 403,
      cause: error,
    });
  }

  if (status === 401) {
    return new AppError({
      code: 'GITHUB_PERMISSION_DENIED',
      message: 'GitHub App authentication rejected.',
      statusCode: 401,
      cause: error,
    });
  }

  if (status === 404 || status === 410) {
    return new AppError({
      code: 'PR_CONTEXT_UNAVAILABLE',
      message: 'Requested GitHub pull request or file was not found.',
      statusCode: status,
      cause: error,
    });
  }

  if (status === 422) {
    return new AppError({
      code: 'PUBLICATION_FAILED',
      message: 'GitHub rejected request parameters (422).',
      statusCode: 422,
      retryClass: 'permanent',
      cause: error,
    });
  }

  if (
    (status !== undefined && status >= 500) ||
    err.code === 'ETIMEDOUT' ||
    err.code === 'ECONNRESET' ||
    err.code === 'EAI_AGAIN'
  ) {
    return new AppError({
      code: 'GITHUB_TRANSIENT_ERROR',
      message: 'Transient GitHub API or network failure.',
      statusCode: status,
      cause: error,
    });
  }

  if (status !== undefined && status >= 400 && status < 500 && status !== 408) {
    return new AppError({
      code: 'PUBLICATION_FAILED',
      message: `GitHub rejected request with HTTP ${String(status)}.`,
      statusCode: status,
      retryClass: 'permanent',
      cause: error,
    });
  }

  return new AppError({
    code: 'GITHUB_TRANSIENT_ERROR',
    message: 'Unexpected GitHub API error.',
    statusCode: status,
    cause: error,
  });
}
