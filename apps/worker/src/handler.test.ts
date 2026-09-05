import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger, type Logger } from '@acrb/observability';
import { handleQueueEvent } from './handler.js';

function silentLog(): Logger {
  return createLogger({ level: 'silent', destination: new Writable() });
}

function jobBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    jobId: 'job-12345678',
    installationId: 421,
    repositoryId: 98765,
    pullRequestNumber: 12,
    headSha: '0f9a4b1e2c3d4e5f60718293a4b5c6d7e8f90a1b',
    submittedAt: '2026-09-05T10:00:00.000Z',
    ...overrides,
  });
}

describe('handleQueueEvent', () => {
  it('processes a valid batch without failures', async () => {
    const result = await handleQueueEvent(
      { Records: [{ messageId: 'm1', body: jobBody() }] },
      silentLog(),
    );
    expect(result.batchItemFailures).toEqual([]);
  });

  it('reports only the failing messages in a mixed batch', async () => {
    const result = await handleQueueEvent(
      {
        Records: [
          { messageId: 'm-good', body: jobBody() },
          { messageId: 'm-bad-json', body: '{nope' },
          { messageId: 'm-bad-schema', body: jobBody({ headSha: 'short' }) },
        ],
      },
      silentLog(),
    );
    expect(result.batchItemFailures).toEqual([
      { itemIdentifier: 'm-bad-json' },
      { itemIdentifier: 'm-bad-schema' },
    ]);
  });

  it('normalizes uppercase head SHAs on the happy path', async () => {
    const result = await handleQueueEvent(
      {
        Records: [
          {
            messageId: 'm1',
            body: jobBody({ headSha: '0F9A4B1E2C3D4E5F60718293A4B5C6D7E8F90A1B' }),
          },
        ],
      },
      silentLog(),
    );
    expect(result.batchItemFailures).toEqual([]);
  });

  it('returns no failures for a completely malformed event', async () => {
    const result = await handleQueueEvent({ Records: 'nope' }, silentLog());
    expect(result.batchItemFailures).toEqual([]);
  });
});
