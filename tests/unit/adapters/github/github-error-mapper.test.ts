import { describe, expect, it } from 'vitest';
import { mapGitHubError } from '../../../../src/adapters/github/github-error-mapper.js';
import { AppError } from '../../../../src/shared/errors.js';

describe('GitHub error and rate-limit mapper', () => {
  it('maps 403 primary rate limit using x-ratelimit-reset header', () => {
    const nowMs = 1_700_000_000_000;
    const err = Object.assign(new Error('API rate limit exceeded'), {
      status: 403,
      response: {
        headers: {
          'x-ratelimit-remaining': '0',
          'x-ratelimit-reset': String(1_700_000_090),
        },
      },
    });

    const mapped = mapGitHubError(err, nowMs);
    expect(mapped).toBeInstanceOf(AppError);
    expect(mapped.code).toBe('GITHUB_RATE_LIMITED');
    expect(mapped.retryAfterSeconds).toBe(90);
  });

  it('maps 429 and 403 secondary rate limits honoring retry-after header', () => {
    const err429 = Object.assign(new Error('You have exceeded a secondary rate limit'), {
      status: 429,
      response: { headers: { 'retry-after': '45' } },
    });
    const mapped = mapGitHubError(err429);
    expect(mapped.code).toBe('GITHUB_RATE_LIMITED');
    expect(mapped.retryAfterSeconds).toBe(45);

    const errSecondary403 = Object.assign(new Error('secondary rate limit'), {
      status: 403,
      response: { headers: {} },
    });
    const mapped403 = mapGitHubError(errSecondary403);
    expect(mapped403.code).toBe('GITHUB_RATE_LIMITED');
    expect(mapped403.retryAfterSeconds).toBeGreaterThanOrEqual(60);
  });

  it('maps 403 permission denied, 404/410 unavailable, and 5xx/network timeouts', () => {
    expect(
      mapGitHubError({ status: 403, message: 'Resource not accessible by integration' }).code,
    ).toBe('GITHUB_PERMISSION_DENIED');
    expect(mapGitHubError({ status: 404, message: 'Not Found' }).code).toBe(
      'PR_CONTEXT_UNAVAILABLE',
    );
    expect(mapGitHubError({ status: 410, message: 'Gone' }).code).toBe('PR_CONTEXT_UNAVAILABLE');
    expect(mapGitHubError({ status: 502, message: 'Bad Gateway' }).code).toBe(
      'GITHUB_TRANSIENT_ERROR',
    );
    expect(mapGitHubError({ code: 'ETIMEDOUT', message: 'connect ETIMEDOUT' }).code).toBe(
      'GITHUB_TRANSIENT_ERROR',
    );
  });
});
