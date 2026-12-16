import { describe, expect, it } from 'vitest';
import {
  AppError,
  ERROR_RETRY_CLASS,
  type ErrorCode,
  isAppError,
  isRetryableError,
  toExternalErrorPayload,
} from '../../../src/shared/errors.js';

describe('shared error taxonomy', () => {
  it('maps every documented error code to a default retry class', () => {
    const expected: Record<ErrorCode, string> = {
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

    expect(ERROR_RETRY_CLASS).toEqual(expected);

    for (const [code, retryClass] of Object.entries(expected)) {
      const error = new AppError({
        code: code as ErrorCode,
        message: `error for ${code}`,
      });
      expect(error.code).toBe(code);
      expect(error.retryClass).toBe(retryClass);
      expect(error.name).toBe('AppError');
    }
  });

  it('classifies retryable vs non-retryable errors accurately', () => {
    expect(isRetryableError(new AppError({ code: 'GITHUB_RATE_LIMITED', message: '429' }))).toBe(
      true,
    );
    expect(isRetryableError(new AppError({ code: 'GITHUB_TRANSIENT_ERROR', message: '502' }))).toBe(
      true,
    );
    expect(
      isRetryableError(new AppError({ code: 'AI_PROVIDER_RATE_LIMITED', message: '429' })),
    ).toBe(true);
    expect(
      isRetryableError(new AppError({ code: 'AI_PROVIDER_UNAVAILABLE', message: '503' })),
    ).toBe(true);
    expect(isRetryableError(new AppError({ code: 'SCANNER_FAILURE', message: 'timeout' }))).toBe(
      true,
    );
    expect(isRetryableError(new AppError({ code: 'PUBLICATION_FAILED', message: '500' }))).toBe(
      true,
    );

    expect(
      isRetryableError(new AppError({ code: 'WEBHOOK_SIGNATURE_INVALID', message: 'bad sig' })),
    ).toBe(false);
    expect(isRetryableError(new AppError({ code: 'PR_SUPERSEDED', message: 'stale' }))).toBe(false);
    expect(isRetryableError(new AppError({ code: 'BUDGET_EXCEEDED', message: 'cap' }))).toBe(false);
    expect(isRetryableError(new AppError({ code: 'AI_OUTPUT_INVALID', message: 'bad' }))).toBe(
      false,
    );
    expect(isRetryableError(new Error('unknown error'))).toBe(false);
    expect(isRetryableError('not-an-error')).toBe(false);
  });

  it('identifies AppError instances with isAppError', () => {
    const appError = new AppError({
      code: 'GITHUB_RATE_LIMITED',
      message: 'Rate limit exceeded',
      statusCode: 429,
      retryAfterSeconds: 60,
      metadata: { installationId: 123, internalToken: 'ghs_secret' },
    });

    expect(isAppError(appError)).toBe(true);
    expect(isAppError(new Error('plain'))).toBe(false);
    expect(isAppError(null)).toBe(false);
    expect(appError.statusCode).toBe(429);
    expect(appError.retryAfterSeconds).toBe(60);
  });

  it('sanitizes external error payloads without leaking stack traces or metadata', () => {
    const appError = new AppError({
      code: 'WEBHOOK_SIGNATURE_INVALID',
      message: 'Invalid webhook signature',
      statusCode: 401,
      metadata: { expectedDigest: 'deadbeef', rawBody: 'sensitive' },
    });

    const externalFromApp = toExternalErrorPayload(appError);
    expect(externalFromApp).toEqual({
      code: 'WEBHOOK_SIGNATURE_INVALID',
      message: 'Invalid webhook signature',
    });
    expect(JSON.stringify(externalFromApp)).not.toContain('deadbeef');
    expect(JSON.stringify(externalFromApp)).not.toContain('stack');

    const rawError = new Error('Internal DynamoDB exception: arn:aws:dynamodb:us-east-1:123456');
    const externalFromRaw = toExternalErrorPayload(rawError);
    expect(externalFromRaw).toEqual({
      code: 'INTERNAL_ERROR',
      message: 'An unexpected internal error occurred.',
    });
    expect(JSON.stringify(externalFromRaw)).not.toContain('DynamoDB');
  });
});
