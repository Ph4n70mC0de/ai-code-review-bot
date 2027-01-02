import { describe, expect, it, vi } from 'vitest';
import type {
  JobTransitionInput,
  ReviewJobRepository,
  ReviewPipeline,
  TransitionResult,
} from '../../../../src/application/review-orchestrator/ports.js';
import { ReviewWorkerService } from '../../../../src/application/review-orchestrator/review-worker.service.js';
import type { InstallationStatus } from '../../../../src/domain/installation/types.js';
import { assertValidJobTransition } from '../../../../src/domain/review/state-machine.js';
import type { PublicationRecord, ReviewJobRecord } from '../../../../src/domain/review/types.js';
import { AppError } from '../../../../src/shared/errors.js';
import { createLogger } from '../../../../src/shared/logger.js';

function makeQueueMessage(overrides: Record<string, unknown> = {}) {
  return {
    reviewId: 'review#10#20#5#sha-head-1#1.0.0',
    outboxId: 'outbox#review#10#20#5#sha-head-1#1.0.0',
    deliveryId: 'del-1',
    correlationId: 'corr-1',
    installationId: 10,
    repositoryId: 20,
    repositoryFullName: 'Ph4n70mC0de/demo',
    pullNumber: 5,
    headSha: 'sha-head-1',
    baseSha: 'sha-base-1',
    reviewProfileVersion: '1.0.0',
    enqueuedAt: '2026-12-16T00:00:00.000Z',
    ...overrides,
  };
}

function makeJob(overrides: Partial<ReviewJobRecord> = {}): ReviewJobRecord {
  return {
    reviewId: 'review#10#20#5#sha-head-1#1.0.0',
    deliveryId: 'del-1',
    correlationId: 'corr-1',
    installationId: 10,
    repositoryId: 20,
    repositoryFullName: 'Ph4n70mC0de/demo',
    pullNumber: 5,
    headSha: 'sha-head-1',
    baseSha: 'sha-base-1',
    reviewProfileVersion: '1.0.0',
    status: 'QUEUED',
    attemptCount: 0,
    createdAt: '2026-12-16T00:00:00.000Z',
    updatedAt: '2026-12-16T00:00:00.000Z',
    ...overrides,
  };
}

function createInMemoryJobRepo(
  initialJobs: ReviewJobRecord[],
  installationStatus: InstallationStatus | null = 'active',
) {
  const jobs = new Map<string, ReviewJobRecord>(initialJobs.map((j) => [j.reviewId, j]));
  const publications = new Map<string, PublicationRecord>();
  const transitions: Array<{ from: string; to: string }> = [];

  const repository: ReviewJobRepository = {
    async getById(reviewId) {
      return Promise.resolve(jobs.get(reviewId) ?? null);
    },
    async getInstallationStatus() {
      return Promise.resolve(installationStatus);
    },
    async transition(input: JobTransitionInput): Promise<TransitionResult> {
      assertValidJobTransition(input.from, input.to);
      const existing = jobs.get(input.reviewId);
      if (!existing || existing.status !== input.from) {
        return Promise.resolve({ applied: false, reason: 'conflict' });
      }
      const next: ReviewJobRecord = {
        ...existing,
        status: input.to,
        updatedAt: input.updatedAt,
        attemptCount: input.incrementAttempt ? existing.attemptCount + 1 : existing.attemptCount,
        ...(input.lastErrorCode !== undefined ? { lastErrorCode: input.lastErrorCode } : {}),
        ...(input.supersededBySha !== undefined ? { supersededBySha: input.supersededBySha } : {}),
      };
      jobs.set(input.reviewId, next);
      transitions.push({ from: input.from, to: input.to });
      return Promise.resolve({ applied: true, job: next });
    },
    async getPublication(reviewId, publicationVersion) {
      return Promise.resolve(publications.get(`${reviewId}#${publicationVersion}`) ?? null);
    },
    async recordPublicationIfAbsent(record) {
      const key = `${record.reviewId}#${record.publicationVersion}`;
      if (publications.has(key)) {
        return Promise.resolve('already_published');
      }
      publications.set(key, record);
      return Promise.resolve('recorded');
    },
    async recordReplayMetadata() {
      return Promise.resolve();
    },
  };

  return { repository, jobs, publications, transitions };
}

function createStubPipeline(overrides: Partial<ReviewPipeline> = {}): ReviewPipeline {
  return {
    checkPrFreshness: vi.fn().mockResolvedValue({ fresh: true, currentHeadSha: 'sha-head-1' }),
    fetchContext: vi.fn().mockResolvedValue({ status: 'ready', context: { changedFiles: 2 } }),
    analyze: vi.fn().mockResolvedValue({ candidateFindingsCount: 1, analysis: { findings: [] } }),
    validate: vi.fn().mockResolvedValue({
      validFindingsCount: 1,
      outcome: 'COMPLETED',
      validatedResult: { summary: 'ok' },
    }),
    publish: vi.fn().mockResolvedValue({ outcome: 'COMPLETED', checkRunId: 777 }),
    ...overrides,
  };
}

describe('ReviewWorkerService', () => {
  it('executes full review lifecycle, records publication, and emits stage telemetry', async () => {
    const logs: string[] = [];
    const job = makeJob();
    const { repository, jobs, transitions, publications } = createInMemoryJobRepo([job]);
    const pipeline = createStubPipeline();

    const worker = new ReviewWorkerService({
      repository,
      pipeline,
      logger: createLogger({
        level: 'info',
        sink: (line) => {
          logs.push(line);
        },
      }),
    });

    const result = await worker.processBatch({
      Records: [{ messageId: 'msg-1', body: JSON.stringify(makeQueueMessage()) }],
    });

    expect(result).toEqual({ batchItemFailures: [] });
    expect(jobs.get(job.reviewId)?.status).toBe('COMPLETED');
    expect(transitions).toEqual([
      { from: 'QUEUED', to: 'FETCHING_CONTEXT' },
      { from: 'FETCHING_CONTEXT', to: 'ANALYZING' },
      { from: 'ANALYZING', to: 'VALIDATING' },
      { from: 'VALIDATING', to: 'PUBLISHING' },
      { from: 'PUBLISHING', to: 'COMPLETED' },
    ]);
    expect(publications.get(`${job.reviewId}#v1`)?.checkRunId).toBe(777);

    const parsedLogs = logs.map((l) => JSON.parse(l) as Record<string, unknown>);
    const completionLog = parsedLogs.find((l) => l['message'] === 'Review job finished');
    expect(completionLog).toMatchObject({
      correlation_id: 'corr-1',
      review_id: job.reviewId,
      final_state: 'COMPLETED',
    });
    expect(typeof completionLog?.['total_ms']).toBe('number');
  });

  it('acknowledges already-terminal jobs without calling pipeline', async () => {
    const job = makeJob({ status: 'COMPLETED' });
    const { repository } = createInMemoryJobRepo([job]);
    const pipeline = createStubPipeline();

    const worker = new ReviewWorkerService({
      repository,
      pipeline,
      logger: createLogger({ level: 'error', sink: () => undefined }),
    });

    const result = await worker.processBatch({
      Records: [{ messageId: 'msg-done', body: JSON.stringify(makeQueueMessage()) }],
    });

    expect(result).toEqual({ batchItemFailures: [] });
    expect(pipeline.fetchContext).not.toHaveBeenCalled();
    expect(pipeline.publish).not.toHaveBeenCalled();
  });

  it('handles concurrent worker claim conflict safely without running pipeline', async () => {
    const job = makeJob({ status: 'QUEUED' });
    const { repository } = createInMemoryJobRepo([job]);
    vi.spyOn(repository, 'transition').mockResolvedValueOnce({
      applied: false,
      reason: 'conflict',
    });
    const pipeline = createStubPipeline();

    const worker = new ReviewWorkerService({
      repository,
      pipeline,
      logger: createLogger({ level: 'error', sink: () => undefined }),
    });

    const result = await worker.processBatch({
      Records: [{ messageId: 'msg-race', body: JSON.stringify(makeQueueMessage()) }],
    });

    expect(result).toEqual({ batchItemFailures: [] });
    expect(pipeline.fetchContext).not.toHaveBeenCalled();
  });

  it('prevents duplicate publication if Publication ledger entry already exists', async () => {
    const job = makeJob({ status: 'FAILED_RETRYABLE', attemptCount: 1 });
    const { repository, publications, jobs } = createInMemoryJobRepo([job]);
    publications.set(`${job.reviewId}#v1`, {
      reviewId: job.reviewId,
      publicationVersion: 'v1',
      headSha: job.headSha,
      outcome: 'COMPLETED',
      publishedAt: '2026-12-16T00:01:00.000Z',
      checkRunId: 555,
    });
    const pipeline = createStubPipeline();

    const worker = new ReviewWorkerService({
      repository,
      pipeline,
      logger: createLogger({ level: 'error', sink: () => undefined }),
    });

    const result = await worker.processBatch({
      Records: [{ messageId: 'msg-dup-pub', body: JSON.stringify(makeQueueMessage()) }],
    });

    expect(result).toEqual({ batchItemFailures: [] });
    expect(pipeline.publish).not.toHaveBeenCalled();
    expect(jobs.get(job.reviewId)?.status).toBe('COMPLETED');
  });

  it('cancels job when installation is suspended or deleted', async () => {
    const job = makeJob();
    const { repository, jobs } = createInMemoryJobRepo([job], 'suspended');
    const pipeline = createStubPipeline();

    const worker = new ReviewWorkerService({
      repository,
      pipeline,
      logger: createLogger({ level: 'error', sink: () => undefined }),
    });

    const result = await worker.processBatch({
      Records: [{ messageId: 'msg-susp', body: JSON.stringify(makeQueueMessage()) }],
    });

    expect(result).toEqual({ batchItemFailures: [] });
    expect(jobs.get(job.reviewId)?.status).toBe('CANCELLED');
    expect(pipeline.fetchContext).not.toHaveBeenCalled();
  });

  it('marks stale job SUPERSEDED before analysis and before publication when head SHA changes', async () => {
    // Case A: Stale before analysis
    const jobA = makeJob({ reviewId: 'review#A' });
    const repoA = createInMemoryJobRepo([jobA]);
    const pipelineA = createStubPipeline({
      checkPrFreshness: vi.fn().mockResolvedValueOnce({
        fresh: false,
        currentHeadSha: 'newer-sha-A',
      }),
    });

    const workerA = new ReviewWorkerService({
      repository: repoA.repository,
      pipeline: pipelineA,
      logger: createLogger({ level: 'error', sink: () => undefined }),
    });

    await workerA.processBatch({
      Records: [
        { messageId: 'msg-a', body: JSON.stringify(makeQueueMessage({ reviewId: 'review#A' })) },
      ],
    });
    expect(repoA.jobs.get('review#A')?.status).toBe('SUPERSEDED');
    expect(repoA.jobs.get('review#A')?.supersededBySha).toBe('newer-sha-A');
    expect(pipelineA.analyze).not.toHaveBeenCalled();

    // Case B: Fresh initially, stale immediately before publication
    const jobB = makeJob({ reviewId: 'review#B' });
    const repoB = createInMemoryJobRepo([jobB]);
    const pipelineB = createStubPipeline({
      checkPrFreshness: vi
        .fn()
        .mockResolvedValueOnce({ fresh: true, currentHeadSha: 'sha-head-1' })
        .mockResolvedValueOnce({ fresh: false, currentHeadSha: 'newer-sha-B' }),
    });

    const workerB = new ReviewWorkerService({
      repository: repoB.repository,
      pipeline: pipelineB,
      logger: createLogger({ level: 'error', sink: () => undefined }),
    });

    await workerB.processBatch({
      Records: [
        { messageId: 'msg-b', body: JSON.stringify(makeQueueMessage({ reviewId: 'review#B' })) },
      ],
    });
    expect(repoB.jobs.get('review#B')?.status).toBe('SUPERSEDED');
    expect(pipelineB.publish).not.toHaveBeenCalled();
  });

  it('transitions to SKIPPED when fetchContext skips the PR', async () => {
    const job = makeJob();
    const { repository, jobs } = createInMemoryJobRepo([job]);
    const pipeline = createStubPipeline({
      fetchContext: vi.fn().mockResolvedValue({ status: 'skipped', reason: 'no_supported_files' }),
    });

    const worker = new ReviewWorkerService({
      repository,
      pipeline,
      logger: createLogger({ level: 'error', sink: () => undefined }),
    });

    const res = await worker.processBatch({
      Records: [{ messageId: 'msg-skip', body: JSON.stringify(makeQueueMessage()) }],
    });

    expect(res).toEqual({ batchItemFailures: [] });
    expect(jobs.get(job.reviewId)?.status).toBe('SKIPPED');
    expect(pipeline.analyze).not.toHaveBeenCalled();
  });

  it('returns only retryable failures in batchItemFailures and fails permanently on non-retryable or exhausted errors', async () => {
    const jobOk = makeJob({ reviewId: 'review#ok' });
    const jobRetry = makeJob({ reviewId: 'review#retry', attemptCount: 1 });
    const jobPerm = makeJob({ reviewId: 'review#perm', attemptCount: 0 });
    const jobExhausted = makeJob({ reviewId: 'review#exhausted', attemptCount: 4 });

    const { repository, jobs } = createInMemoryJobRepo([jobOk, jobRetry, jobPerm, jobExhausted]);

    const pipeline = createStubPipeline({
      analyze: vi
        .fn()
        .mockImplementation(async ({ message }: { message: { reviewId: string } }) => {
          if (message.reviewId === 'review#retry' || message.reviewId === 'review#exhausted') {
            throw new AppError({ code: 'AI_PROVIDER_UNAVAILABLE', message: '503' });
          }
          if (message.reviewId === 'review#perm') {
            throw new AppError({ code: 'GITHUB_PERMISSION_DENIED', message: '403' });
          }
          return Promise.resolve({ candidateFindingsCount: 0, analysis: {} });
        }),
    });

    const metricsIncrement = vi.fn();
    const worker = new ReviewWorkerService({
      repository,
      pipeline,
      maxAttempts: 5,
      metrics: { emit: vi.fn(), increment: metricsIncrement },
      logger: createLogger({ level: 'error', sink: () => undefined }),
    });

    const result = await worker.processBatch({
      Records: [
        { messageId: 'm-ok', body: JSON.stringify(makeQueueMessage({ reviewId: 'review#ok' })) },
        {
          messageId: 'm-retry',
          body: JSON.stringify(makeQueueMessage({ reviewId: 'review#retry' })),
        },
        {
          messageId: 'm-perm',
          body: JSON.stringify(makeQueueMessage({ reviewId: 'review#perm' })),
        },
        {
          messageId: 'm-exhausted',
          body: JSON.stringify(makeQueueMessage({ reviewId: 'review#exhausted' })),
        },
        { messageId: 'm-bad-json', body: '{not-json' },
      ],
    });

    expect(result).toEqual({
      batchItemFailures: [{ itemIdentifier: 'm-retry' }, { itemIdentifier: 'm-exhausted' }],
    });
    expect(jobs.get('review#ok')?.status).toBe('COMPLETED');
    expect(jobs.get('review#retry')?.status).toBe('FAILED_RETRYABLE');
    expect(jobs.get('review#perm')?.status).toBe('FAILED_PERMANENT');
    expect(jobs.get('review#exhausted')?.status).toBe('FAILED_PERMANENT');
    expect(metricsIncrement).toHaveBeenCalledWith('GitHubPermissionDenied');
  });
});
