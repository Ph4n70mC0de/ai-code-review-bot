import { describe, expect, it } from 'vitest';
import { InMemoryJobStore } from './store-memory.js';
import { StateConflictError } from './job-store.js';

const newJob = {
  jobId: 'job-1',
  jobKey: '421:98765:12:0f9a',
  installationId: 421,
  repositoryId: 98765,
  repositoryFullName: 'octocat/hello-world',
  pullRequestNumber: 12,
  headSha: '0f9a',
  lastDeliveryId: 'delivery-1',
};

describe('InMemoryJobStore', () => {
  it('creates a job in RECEIVED state and returns the same record for duplicates', async () => {
    const store = new InMemoryJobStore();
    const first = await store.createJobIfAbsent(newJob, '2026-09-05T10:00:00Z');
    expect(first.created).toBe(true);
    expect(first.job.state).toBe('RECEIVED');

    const second = await store.createJobIfAbsent(newJob, '2026-09-05T10:01:00Z');
    expect(second.created).toBe(false);
    expect(second.job.jobId).toBe('job-1');
    expect(second.job.createdAt).toBe('2026-09-05T10:00:00Z');
  });

  it('looks jobs up by id and by key', async () => {
    const store = new InMemoryJobStore();
    await store.createJobIfAbsent(newJob, '2026-09-05T10:00:00Z');
    expect((await store.getJobByKey('421:98765:12:0f9a'))?.jobId).toBe('job-1');
    expect((await store.getJob('job-1'))?.jobKey).toBe('421:98765:12:0f9a');
    expect(await store.getJob('missing')).toBeNull();
    expect(await store.getJobByKey('missing')).toBeNull();
  });

  it('applies valid transitions and stamps timestamps', async () => {
    const store = new InMemoryJobStore();
    await store.createJobIfAbsent(newJob, '2026-09-05T10:00:00Z');

    const queued = await store.transitionState(
      'job-1',
      'RECEIVED',
      'QUEUED',
      '2026-09-05T10:00:01Z',
    );
    expect(queued.state).toBe('QUEUED');

    const running = await store.transitionState(
      'job-1',
      'QUEUED',
      'RUNNING',
      '2026-09-05T10:00:02Z',
      {
        startedAt: '2026-09-05T10:00:02Z',
      },
    );
    expect(running.startedAt).toBe('2026-09-05T10:00:02Z');

    const completed = await store.transitionState(
      'job-1',
      'RUNNING',
      'COMPLETED',
      '2026-09-05T10:00:05Z',
      {
        completedAt: '2026-09-05T10:00:05Z',
      },
    );
    expect(completed.completedAt).toBe('2026-09-05T10:00:05Z');
  });

  it('rejects transitions from a state the job is no longer in', async () => {
    const store = new InMemoryJobStore();
    await store.createJobIfAbsent(newJob, '2026-09-05T10:00:00Z');
    await store.transitionState('job-1', 'RECEIVED', 'QUEUED', '2026-09-05T10:00:01Z');

    await expect(
      store.transitionState('job-1', 'RECEIVED', 'QUEUED', '2026-09-05T10:00:02Z'),
    ).rejects.toBeInstanceOf(StateConflictError);
  });

  it('returns copies, not live references', async () => {
    const store = new InMemoryJobStore();
    await store.createJobIfAbsent(newJob, '2026-09-05T10:00:00Z');
    const job = await store.getJob('job-1');
    job!.state = 'COMPLETED';
    expect((await store.getJob('job-1'))?.state).toBe('RECEIVED');
  });
});
