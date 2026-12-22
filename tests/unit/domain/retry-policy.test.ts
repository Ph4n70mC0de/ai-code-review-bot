import { describe, expect, it } from 'vitest';
import {
  classifyWorkerFailure,
  computeRetryDelaySeconds,
} from '../../../src/domain/policies/retry-policy.js';
import { AppError } from '../../../src/shared/errors.js';

describe('worker retry and backoff policy', () => {
  it('computes exponential backoff with bounded jitter and caps at maxDelaySeconds', () => {
    const d1 = computeRetryDelaySeconds({ attempt: 1, baseDelaySeconds: 10, random: () => 0.5 });
    const d2 = computeRetryDelaySeconds({ attempt: 2, baseDelaySeconds: 10, random: () => 0.5 });
    const d3 = computeRetryDelaySeconds({ attempt: 3, baseDelaySeconds: 10, random: () => 0.5 });
    const capped = computeRetryDelaySeconds({
      attempt: 10,
      baseDelaySeconds: 10,
      maxDelaySeconds: 900,
      random: () => 1,
    });

    expect(d1).toBeGreaterThanOrEqual(10);
    expect(d2).toBeGreaterThan(d1);
    expect(d3).toBeGreaterThan(d2);
    expect(capped).toBe(900);
  });

  it('honors retryAfterSeconds when provided and caps at maxDelaySeconds', () => {
    const honored = computeRetryDelaySeconds({
      attempt: 1,
      retryAfterSeconds: 120,
      maxDelaySeconds: 900,
      random: () => 0,
    });
    const capped = computeRetryDelaySeconds({
      attempt: 1,
      retryAfterSeconds: 2000,
      maxDelaySeconds: 900,
      random: () => 0,
    });

    expect(honored).toBe(120);
    expect(capped).toBe(900);
  });

  it('classifies terminal supersede, inactive installation, and budget exhaustion without retrying', () => {
    expect(
      classifyWorkerFailure(new AppError({ code: 'PR_SUPERSEDED', message: 'head changed' }), {
        attempt: 1,
        maxAttempts: 5,
      }),
    ).toEqual({
      nextState: 'SUPERSEDED',
      shouldRetry: false,
      errorCode: 'PR_SUPERSEDED',
    });

    expect(
      classifyWorkerFailure(new AppError({ code: 'INSTALLATION_INACTIVE', message: 'suspended' }), {
        attempt: 1,
        maxAttempts: 5,
      }),
    ).toEqual({
      nextState: 'CANCELLED',
      shouldRetry: false,
      errorCode: 'INSTALLATION_INACTIVE',
    });

    expect(
      classifyWorkerFailure(new AppError({ code: 'BUDGET_EXCEEDED', message: 'cap hit' }), {
        attempt: 1,
        maxAttempts: 5,
      }),
    ).toEqual({
      nextState: 'PARTIAL',
      shouldRetry: false,
      errorCode: 'BUDGET_EXCEEDED',
    });
  });

  it('retries transient/rate-limit errors below maxAttempts and fails permanently at maxAttempts', () => {
    const retryDecision = classifyWorkerFailure(
      new AppError({
        code: 'AI_PROVIDER_UNAVAILABLE',
        message: 'upstream 503',
      }),
      { attempt: 2, maxAttempts: 5, random: () => 0 },
    );

    expect(retryDecision.nextState).toBe('FAILED_RETRYABLE');
    expect(retryDecision.shouldRetry).toBe(true);
    expect(retryDecision.errorCode).toBe('AI_PROVIDER_UNAVAILABLE');
    expect(retryDecision.delaySeconds).toBeGreaterThan(0);

    const exhaustedDecision = classifyWorkerFailure(
      new AppError({
        code: 'GITHUB_RATE_LIMITED',
        message: '429',
        retryAfterSeconds: 60,
      }),
      { attempt: 5, maxAttempts: 5 },
    );

    expect(exhaustedDecision).toEqual({
      nextState: 'FAILED_PERMANENT',
      shouldRetry: false,
      routeToDlq: true,
      errorCode: 'GITHUB_RATE_LIMITED',
    });
  });

  it('classifies permanent AppErrors and unknown Errors as FAILED_PERMANENT', () => {
    expect(
      classifyWorkerFailure(
        new AppError({ code: 'GITHUB_PERMISSION_DENIED', message: '403 missing check write' }),
        { attempt: 1, maxAttempts: 5 },
      ),
    ).toEqual({
      nextState: 'FAILED_PERMANENT',
      shouldRetry: false,
      errorCode: 'GITHUB_PERMISSION_DENIED',
    });

    expect(
      classifyWorkerFailure(new Error('unexpected bug'), { attempt: 1, maxAttempts: 5 }),
    ).toEqual({
      nextState: 'FAILED_PERMANENT',
      shouldRetry: false,
      errorCode: 'INTERNAL_ERROR',
    });
  });
});
