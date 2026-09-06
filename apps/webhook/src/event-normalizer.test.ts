import { describe, expect, it } from 'vitest';
import { normalizePullRequestEvent, RELEVANT_ACTIONS } from './event-normalizer.js';

const HEAD_SHA = '0f9a4b1e2c3d4e5f60718293a4b5c6d7e8f90a1b';

function payload(overrides: Record<string, unknown> = {}): unknown {
  return {
    action: 'opened',
    number: 12,
    pull_request: { draft: false, head: { sha: HEAD_SHA } },
    repository: { id: 98765, full_name: 'octocat/hello-world' },
    installation: { id: 421 },
    ...overrides,
  };
}

describe('normalizePullRequestEvent', () => {
  it('accepts every reviewable action', () => {
    for (const action of RELEVANT_ACTIONS) {
      const result = normalizePullRequestEvent('pull_request', payload({ action }));
      expect(result).toMatchObject({
        accepted: true,
        event: {
          action,
          installationId: 421,
          pullRequestNumber: 12,
          headSha: HEAD_SHA,
        },
      });
    }
  });

  it('lowercases the head SHA', () => {
    const result = normalizePullRequestEvent(
      'pull_request',
      payload({ pull_request: { draft: false, head: { sha: HEAD_SHA.toUpperCase() } } }),
    );
    expect(result.accepted && result.event.headSha).toBe(HEAD_SHA);
  });

  it('rejects other event types', () => {
    expect(normalizePullRequestEvent('push', payload())).toMatchObject({
      accepted: false,
      reason: /push/,
    });
  });

  it('rejects actions that do not change reviewable code', () => {
    const result = normalizePullRequestEvent('pull_request', payload({ action: 'assigned' }));
    expect(result).toMatchObject({ accepted: false, reason: /assigned/ });
  });

  it('rejects draft pull requests', () => {
    expect(
      normalizePullRequestEvent(
        'pull_request',
        payload({ pull_request: { draft: true, head: { sha: HEAD_SHA } } }),
      ),
    ).toMatchObject({ accepted: false, reason: /draft/ });
  });

  it('rejects events without an installation', () => {
    const withoutInstallation = payload({ installation: undefined });
    expect(normalizePullRequestEvent('pull_request', withoutInstallation)).toMatchObject({
      accepted: false,
      reason: /installation/,
    });
  });

  it('rejects malformed payloads', () => {
    expect(normalizePullRequestEvent('pull_request', { action: 'opened' })).toMatchObject({
      accepted: false,
      reason: /malformed/,
    });
  });

  it('rejects invalid head SHAs', () => {
    expect(
      normalizePullRequestEvent(
        'pull_request',
        payload({ pull_request: { draft: false, head: { sha: 'nope' } } }),
      ),
    ).toMatchObject({ accepted: false, reason: /malformed/ });
  });
});
