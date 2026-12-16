import { describe, expect, it } from 'vitest';
import {
  buildDeliveryKey,
  buildInstallationKey,
  buildOutboxKey,
  buildPublicationKey,
  buildPullRequestJobsGsiKey,
  buildRepositoryInstallationKey,
  buildReviewIdentity,
} from '../../../src/domain/review/idempotency.js';

describe('domain idempotency keys', () => {
  it('builds deterministic keys matching Section 7.2 conventions', () => {
    const reviewId = buildReviewIdentity({
      installationId: 101,
      repositoryId: 202,
      pullNumber: 17,
      headSha: 'abc123def456',
      reviewProfileVersion: '1.0.0',
    });

    expect(reviewId).toBe('review#101#202#17#abc123def456#1.0.0');
    expect(buildDeliveryKey('del-uuid-1')).toBe('delivery#del-uuid-1');
    expect(buildOutboxKey(reviewId)).toBe('outbox#review#101#202#17#abc123def456#1.0.0');
    expect(buildPublicationKey(reviewId, 'v1')).toBe(
      'publication#review#101#202#17#abc123def456#1.0.0#v1',
    );
    expect(buildInstallationKey(101)).toBe('installation#101');
    expect(buildRepositoryInstallationKey(101, 202)).toBe('repo#101#202');
    expect(buildPullRequestJobsGsiKey(101, 202, 17)).toBe('PR#101#202#17');
  });

  it('rejects invalid or empty key segments', () => {
    expect(() => buildDeliveryKey('')).toThrow();
    expect(() => buildDeliveryKey('   ')).toThrow();
    expect(() => buildInstallationKey(0)).toThrow();
    expect(() => buildInstallationKey(-5)).toThrow();
    expect(() => buildInstallationKey(1.5)).toThrow();
    expect(() =>
      buildReviewIdentity({
        installationId: 1,
        repositoryId: 2,
        pullNumber: 0,
        headSha: 'abc',
        reviewProfileVersion: '1.0.0',
      }),
    ).toThrow();
    expect(() =>
      buildReviewIdentity({
        installationId: 1,
        repositoryId: 2,
        pullNumber: 3,
        headSha: '   ',
        reviewProfileVersion: '1.0.0',
      }),
    ).toThrow();
  });
});
