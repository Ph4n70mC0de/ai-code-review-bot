import { describe, expect, it, vi } from 'vitest';
import {
  DlqReplayService,
  type DlqReplayOptions,
} from '../../../../src/application/operations/dlq-replay.service.js';
import type {
  DlqMessage,
  DlqQueueAdapter,
  OperatorReplayRepository,
  OperatorReplayResetInput,
} from '../../../../src/application/operations/ports.js';
import type { TransitionResult } from '../../../../src/application/review-orchestrator/ports.js';
import type { ReviewQueueMessage } from '../../../../src/application/webhook/ports.js';
import type { InstallationStatus } from '../../../../src/domain/installation/types.js';
import type {
  PublicationRecord,
  ReviewJobRecord,
  ReviewJobState,
} from '../../../../src/domain/review/types.js';
import { createLogger } from '../../../../src/shared/logger.js';

function makeMessage(overrides: Partial<ReviewQueueMessage> = {}): ReviewQueueMessage {
  return {
    reviewId: 'review#101#202#42#aaaa#1.0.0',
    outboxId: 'outbox#review#101#202#42#aaaa#1.0.0',
    deliveryId: 'del-100',
    correlationId: 'corr-100',
    installationId: 101,
    repositoryId: 202,
    repositoryFullName: 'acme/widget',
    pullNumber: 42,
    headSha: 'aaaa',
    baseSha: '1111',
    reviewProfileVersion: '1.0.0',
    enqueuedAt: '2026-12-16T01:00:00.000Z',
    ...overrides,
  };
}

function makeJob(overrides: Partial<ReviewJobRecord> = {}): ReviewJobRecord {
  return {
    reviewId: 'review#101#202#42#aaaa#1.0.0',
    deliveryId: 'del-100',
    correlationId: 'corr-100',
    installationId: 101,
    repositoryId: 202,
    repositoryFullName: 'acme/widget',
    pullNumber: 42,
    headSha: 'aaaa',
    baseSha: '1111',
    reviewProfileVersion: '1.0.0',
    status: 'FAILED_PERMANENT',
    attemptCount: 3,
    createdAt: '2026-12-16T01:00:00.000Z',
    updatedAt: '2026-12-16T01:05:00.000Z',
    lastErrorCode: 'AI_PROVIDER_UNAVAILABLE',
    ...overrides,
  };
}

function createFakeRepo(params?: {
  jobs?: ReviewJobRecord[];
  installations?: Record<number, InstallationStatus>;
  publications?: PublicationRecord[];
  conflictOnReset?: boolean;
}) {
  const jobs = new Map<string, ReviewJobRecord>();
  for (const job of params?.jobs ?? [makeJob()]) {
    jobs.set(job.reviewId, job);
  }
  const installations = new Map<number, InstallationStatus>(
    Object.entries(params?.installations ?? { 101: 'active' }).map(
      ([k, v]): readonly [number, InstallationStatus] => [Number(k), v as InstallationStatus],
    ),
  );
  const publications = new Map<string, PublicationRecord>();
  for (const pub of params?.publications ?? []) {
    publications.set(`${pub.reviewId}#${pub.publicationVersion}`, pub);
  }

  const resetCalls: OperatorReplayResetInput[] = [];

  const repository: OperatorReplayRepository = {
    getById: (reviewId) => Promise.resolve(jobs.get(reviewId) ?? null),
    getInstallationStatus: (installationId) =>
      Promise.resolve(installations.get(installationId) ?? null),
    getPublication: (reviewId, publicationVersion) =>
      Promise.resolve(publications.get(`${reviewId}#${publicationVersion}`) ?? null),
    recordReplayMetadata: () => Promise.resolve(),
    resetForOperatorReplay: (input): Promise<TransitionResult> => {
      resetCalls.push(input);
      if (params?.conflictOnReset) {
        return Promise.resolve({ applied: false, reason: 'conflict' });
      }
      const existing = jobs.get(input.reviewId);
      if (!existing) {
        return Promise.resolve({ applied: false, reason: 'conflict' });
      }
      const updated: ReviewJobRecord = {
        ...existing,
        status: 'QUEUED',
        updatedAt: input.replayedAt,
        replayMetadata: {
          replayedBy: input.replayedBy,
          reason: input.reason,
          replayedAt: input.replayedAt,
        },
      };
      jobs.set(input.reviewId, updated);
      return Promise.resolve({ applied: true, job: updated });
    },
  };

  return { repository, jobs, resetCalls };
}

function createFakeQueue(messages: DlqMessage[], options?: { failSend?: boolean }) {
  const sent: ReviewQueueMessage[] = [];
  const deleted: string[] = [];
  const released: string[] = [];

  const queue: DlqQueueAdapter = {
    receiveBatch: vi.fn(() => Promise.resolve(messages)),
    sendToMainQueue: vi.fn((msg: ReviewQueueMessage) => {
      if (options?.failSend) {
        return Promise.reject(new Error('SQS send failure'));
      }
      sent.push(msg);
      return Promise.resolve();
    }),
    deleteFromDlq: vi.fn((handle: string) => {
      deleted.push(handle);
      return Promise.resolve();
    }),
    releaseVisibility: vi.fn((handle: string) => {
      released.push(handle);
      return Promise.resolve();
    }),
  };

  return { queue, sent, deleted, released };
}

describe('DlqReplayService', () => {
  const logger = createLogger({ level: 'error', sink: () => undefined });

  it('inspects DLQ messages without mutating state or deleting messages', async () => {
    const msg = makeMessage();
    const { repository, resetCalls } = createFakeRepo();
    const { queue, sent, deleted, released } = createFakeQueue([
      {
        messageId: 'm-1',
        receiptHandle: 'rh-1',
        body: JSON.stringify(msg),
        approximateReceiveCount: 3,
      },
    ]);

    const service = new DlqReplayService({
      queue,
      repository,
      logger,
      now: () => new Date('2026-12-16T02:00:00.000Z'),
    });

    const report = await service.execute({
      mode: 'inspect',
      maxMessages: 10,
      dryRun: true,
      confirmed: false,
    });

    expect(report.mode).toBe('inspect');
    expect(report.dryRun).toBe(true);
    expect(report.eligibleCount).toBe(1);
    expect(report.replayedCount).toBe(0);
    expect(report.items[0]?.outcome).toBe('eligible_for_replay');
    expect(resetCalls).toHaveLength(0);
    expect(sent).toHaveLength(0);
    expect(deleted).toHaveLength(0);
    expect(released).toEqual(['rh-1']);
  });

  it('requires --confirm and operator metadata when executing live replay', async () => {
    const { repository } = createFakeRepo();
    const { queue } = createFakeQueue([]);
    const service = new DlqReplayService({ queue, repository, logger });

    const invalidCases: DlqReplayOptions[] = [
      {
        mode: 'replay',
        maxMessages: 5,
        dryRun: false,
        confirmed: false,
        replayedBy: 'alice',
        reason: 'retry',
      },
      {
        mode: 'replay',
        maxMessages: 5,
        dryRun: false,
        confirmed: true,
        replayedBy: '   ',
        reason: 'retry',
      },
      {
        mode: 'replay',
        maxMessages: 5,
        dryRun: false,
        confirmed: true,
        replayedBy: 'alice',
        reason: '',
      },
    ];

    for (const opts of invalidCases) {
      await expect(service.execute(opts)).rejects.toThrow();
    }
  });

  it('replays eligible messages atomically, deduplicates batch duplicates, and leaves skipped items intact', async () => {
    const msg1 = makeMessage();
    const msgPublished = makeMessage({ reviewId: 'review#101#202#43#bbbb#1.0.0', pullNumber: 43 });
    const msgInactive = makeMessage({
      reviewId: 'review#999#202#44#cccc#1.0.0',
      installationId: 999,
      pullNumber: 44,
    });
    const msgTerminal = makeMessage({ reviewId: 'review#101#202#45#dddd#1.0.0', pullNumber: 45 });

    const { repository, jobs } = createFakeRepo({
      jobs: [
        makeJob({ reviewId: msg1.reviewId, status: 'FAILED_PERMANENT' }),
        makeJob({ reviewId: msgPublished.reviewId, status: 'COMPLETED' as ReviewJobState }),
        makeJob({
          reviewId: msgInactive.reviewId,
          installationId: 999,
          status: 'FAILED_PERMANENT',
        }),
        makeJob({ reviewId: msgTerminal.reviewId, status: 'SUPERSEDED' }),
      ],
      installations: { 101: 'active', 999: 'deleted' },
      publications: [
        {
          reviewId: msgPublished.reviewId,
          publicationVersion: 'v1',
          headSha: 'bbbb',
          outcome: 'COMPLETED',
          publishedAt: '2026-12-16T01:02:00.000Z',
        },
      ],
    });

    const { queue, sent, deleted, released } = createFakeQueue([
      { messageId: 'm-eligible', receiptHandle: 'rh-eligible', body: JSON.stringify(msg1) },
      { messageId: 'm-dup', receiptHandle: 'rh-dup', body: JSON.stringify(msg1) },
      { messageId: 'm-pub', receiptHandle: 'rh-pub', body: JSON.stringify(msgPublished) },
      { messageId: 'm-inact', receiptHandle: 'rh-inact', body: JSON.stringify(msgInactive) },
      { messageId: 'm-term', receiptHandle: 'rh-term', body: JSON.stringify(msgTerminal) },
      { messageId: 'm-bad', receiptHandle: 'rh-bad', body: 'not-json' },
    ]);

    const service = new DlqReplayService({
      queue,
      repository,
      logger,
      now: () => new Date('2026-12-16T02:10:00.000Z'),
    });

    const report = await service.execute({
      mode: 'replay',
      maxMessages: 20,
      dryRun: false,
      confirmed: true,
      replayedBy: 'oncall-eng',
      reason: 'OpenAI outage mitigated',
    });

    expect(report.replayedCount).toBe(1);
    expect(report.skippedCount).toBe(5);
    expect(report.purgedCount).toBe(0);
    expect(sent).toEqual([msg1]);
    expect(deleted).toEqual(['rh-eligible']);
    expect(released).toEqual(['rh-dup', 'rh-pub', 'rh-inact', 'rh-term', 'rh-bad']);
    expect(jobs.get(msg1.reviewId)?.status).toBe('QUEUED');
    expect(jobs.get(msg1.reviewId)?.replayMetadata).toEqual({
      replayedBy: 'oncall-eng',
      reason: 'OpenAI outage mitigated',
      replayedAt: '2026-12-16T02:10:00.000Z',
    });
  });

  it('preserves DLQ message if sending to main queue fails', async () => {
    const msg = makeMessage();
    const { repository } = createFakeRepo();
    const { queue, deleted, released } = createFakeQueue(
      [{ messageId: 'm-1', receiptHandle: 'rh-1', body: JSON.stringify(msg) }],
      { failSend: true },
    );

    const service = new DlqReplayService({ queue, repository, logger });
    const report = await service.execute({
      mode: 'replay',
      maxMessages: 5,
      dryRun: false,
      confirmed: true,
      replayedBy: 'oncall',
      reason: 'recovery',
    });

    expect(report.failedCount).toBe(1);
    expect(deleted).toHaveLength(0);
    expect(released).toEqual(['rh-1']);
  });
});
