import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger, type Logger } from '@acrb/observability';
import { InMemoryJobStore } from '@acrb/review-domain';
import { handleQueueEvent } from './handler.js';

function silentLog(): Logger {
  return createLogger({ level: 'silent', destination: new Writable() });
}

const HEAD_SHA = '0f9a4b1e2c3d4e5f60718293a4b5c6d7e8f90a1b';

function jobBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    jobId: 'job-12345678',
    installationId: 421,
    repositoryId: 98765,
    pullRequestNumber: 12,
    headSha: HEAD_SHA,
    submittedAt: '2026-09-05T10:00:00.000Z',
    ...overrides,
  });
}

async function seedJob(store: InMemoryJobStore, state = 'QUEUED'): Promise<void> {
  await store.createJobIfAbsent(
    {
      jobId: 'job-12345678',
      jobKey: `421:98765:12:${HEAD_SHA}`,
      installationId: 421,
      repositoryId: 98765,
      repositoryFullName: 'octocat/hello-world',
      pullRequestNumber: 12,
      headSha: HEAD_SHA,
    },
    '2026-09-05T10:00:00.000Z',
  );
  await store.transitionState('job-12345678', 'RECEIVED', 'QUEUED', '2026-09-05T10:00:01.000Z');
  if (state === 'RETRYING') {
    // Drive the job through a failed attempt so its recorded state matches
    // what SQS redelivery would observe.
    await store.transitionState('job-12345678', 'QUEUED', 'RUNNING', '2026-09-05T10:00:02.000Z');
    await store.transitionState('job-12345678', 'RUNNING', 'RETRYING', '2026-09-05T10:00:03.000Z', {
      errorCode: 'previous attempt failed',
    });
  }
}

describe('handleQueueEvent', () => {
  it('runs a queued job to COMPLETED and invokes the review function', async () => {
    const store = new InMemoryJobStore();
    await seedJob(store);
    const reviewed: string[] = [];

    const result = await handleQueueEvent(
      { Records: [{ messageId: 'm1', body: jobBody() }] },
      silentLog(),
      {
        jobStore: store,
        reviewJob: async (job) => {
          reviewed.push(job.jobId);
        },
      },
    );

    expect(result.batchItemFailures).toEqual([]);
    expect(reviewed).toEqual(['job-12345678']);
    const job = await store.getJob('job-12345678');
    expect(job?.state).toBe('COMPLETED');
    expect(job?.completedAt).toBeDefined();
    expect(job?.attemptCount).toBe(1);
  });

  it('marks a failing job RETRYING and reports the failure for redelivery', async () => {
    const store = new InMemoryJobStore();
    await seedJob(store);

    const result = await handleQueueEvent(
      { Records: [{ messageId: 'm1', body: jobBody() }] },
      silentLog(),
      {
        jobStore: store,
        reviewJob: async () => {
          throw new Error('model provider timed out');
        },
        maxReceiveCount: 3,
      },
    );

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'm1' }]);
    const job = await store.getJob('job-12345678');
    expect(job?.state).toBe('RETRYING');
    expect(job?.errorCode).toBe('model provider timed out');
  });

  it('resumes RETRYING jobs on redelivery and completes them', async () => {
    const store = new InMemoryJobStore();
    await seedJob(store, 'RETRYING');

    const result = await handleQueueEvent(
      {
        Records: [
          { messageId: 'm1', body: jobBody(), attributes: { ApproximateReceiveCount: '2' } },
        ],
      },
      silentLog(),
      { jobStore: store },
    );

    expect(result.batchItemFailures).toEqual([]);
    const job = await store.getJob('job-12345678');
    expect(job?.state).toBe('COMPLETED');
    expect(job?.attemptCount).toBe(2);
  });

  it('marks DEAD_LETTER at maxReceiveCount and keeps the failure reported', async () => {
    const store = new InMemoryJobStore();
    await seedJob(store);

    const result = await handleQueueEvent(
      {
        Records: [
          { messageId: 'm1', body: jobBody(), attributes: { ApproximateReceiveCount: '5' } },
        ],
      },
      silentLog(),
      {
        jobStore: store,
        reviewJob: async () => {
          throw new Error('persistent failure');
        },
        maxReceiveCount: 5,
      },
    );

    expect(result.batchItemFailures).toEqual([{ itemIdentifier: 'm1' }]);
    const job = await store.getJob('job-12345678');
    expect(job?.state).toBe('DEAD_LETTER');
  });

  it('discards messages without a job record without failing the batch', async () => {
    const store = new InMemoryJobStore();
    const result = await handleQueueEvent(
      { Records: [{ messageId: 'm1', body: jobBody() }] },
      silentLog(),
      { jobStore: store },
    );
    expect(result.batchItemFailures).toEqual([]);
  });

  it('reports only failing messages in a mixed batch', async () => {
    const store = new InMemoryJobStore();
    await seedJob(store);
    await store.createJobIfAbsent(
      {
        jobId: 'job-87654321',
        jobKey: '421:98765:13:bbbb',
        installationId: 421,
        repositoryId: 98765,
        repositoryFullName: 'octocat/hello-world',
        pullRequestNumber: 13,
        headSha: 'bbbb4b1e2c3d4e5f60718293a4b5c6d7e8f90a1b',
      },
      '2026-09-05T10:00:00.000Z',
    );
    await store.transitionState('job-87654321', 'RECEIVED', 'QUEUED', '2026-09-05T10:00:01.000Z');

    const reviewed: string[] = [];
    const result = await handleQueueEvent(
      {
        Records: [
          { messageId: 'm-bad-json', body: '{nope' },
          { messageId: 'm-bad-schema', body: jobBody({ headSha: 'short' }) },
          { messageId: 'm-ok-1', body: jobBody() },
          { messageId: 'm-ok-2', body: jobBody({ jobId: 'job-87654321' }) },
        ],
      },
      silentLog(),
      {
        jobStore: store,
        reviewJob: async (job) => {
          reviewed.push(job.jobId);
        },
      },
    );

    expect(result.batchItemFailures).toEqual([
      { itemIdentifier: 'm-bad-json' },
      { itemIdentifier: 'm-bad-schema' },
    ]);
    expect(reviewed).toEqual(['job-12345678', 'job-87654321']);
  });

  it('returns no failures for a completely malformed event', async () => {
    const store = new InMemoryJobStore();
    const result = await handleQueueEvent({ Records: 'nope' }, silentLog(), { jobStore: store });
    expect(result.batchItemFailures).toEqual([]);
  });
});
