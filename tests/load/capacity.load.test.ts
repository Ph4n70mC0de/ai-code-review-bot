import { createHmac } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { describe, expect, it, vi } from 'vitest';
import { OpenAIReviewProvider } from '../../src/adapters/ai/openai-review.provider.js';
import { CuratedLearningResourceCatalogue } from '../../src/adapters/resources/curated-learning-resource.catalogue.js';
import { BuiltInStaticAnalyzer } from '../../src/adapters/scanner/builtin-analyzer.js';
import { HybridStaticAnalyzer } from '../../src/adapters/scanner/hybrid-static-analyzer.js';
import { GitHubReviewPublisher } from '../../src/application/publication/github-review.publisher.js';
import { AiReviewService } from '../../src/application/review-orchestrator/ai-review.service.js';
import { DefaultReviewPipeline } from '../../src/application/review-orchestrator/default-review.pipeline.js';
import { FindingValidationService } from '../../src/application/review-orchestrator/finding-validation.service.js';
import type { GitHubClient } from '../../src/application/review-orchestrator/github.port.js';
import type {
  JobTransitionInput,
  RecordReplayMetadataInput,
  ReviewJobRepository,
  TransitionResult,
} from '../../src/application/review-orchestrator/ports.js';
import { PrContextService } from '../../src/application/review-orchestrator/pr-context.service.js';
import { ReviewWorkerService } from '../../src/application/review-orchestrator/review-worker.service.js';
import type {
  ReviewQueueMessage,
  WebhookIngestionRepository,
} from '../../src/application/webhook/ports.js';
import { WebhookIngestionService } from '../../src/application/webhook/webhook-ingestion.service.js';
import type { InstallationStatus } from '../../src/domain/installation/types.js';
import {
  CostBudgetTracker,
  InstallationFairnessLimiter,
} from '../../src/domain/policies/operational-controls.js';
import type {
  ChangedFileRecord,
  PreparedPullRequestContext,
} from '../../src/domain/review/context.types.js';
import { parseUnifiedDiffPatch } from '../../src/domain/review/diff-parser.js';
import { buildReviewIdentity } from '../../src/domain/review/idempotency.js';
import { canTransitionJobState } from '../../src/domain/review/state-machine.js';
import type { PublicationRecord, ReviewJobRecord } from '../../src/domain/review/types.js';
import { createLogger } from '../../src/shared/logger.js';
import { type SimulatedPrJobRecord, computeCapacityReport } from './capacity-simulation.js';

class LoadTestRepository implements ReviewJobRepository {
  readonly jobs = new Map<string, ReviewJobRecord>();
  readonly publications = new Map<string, PublicationRecord>();

  seed(message: ReviewQueueMessage): void {
    if (this.jobs.has(message.reviewId)) {
      return;
    }
    this.jobs.set(message.reviewId, {
      reviewId: message.reviewId,
      deliveryId: message.deliveryId,
      correlationId: message.correlationId,
      installationId: message.installationId,
      repositoryId: message.repositoryId,
      repositoryFullName: message.repositoryFullName,
      pullNumber: message.pullNumber,
      headSha: message.headSha,
      baseSha: message.baseSha,
      reviewProfileVersion: message.reviewProfileVersion,
      status: 'QUEUED',
      attemptCount: 0,
      createdAt: message.enqueuedAt,
      updatedAt: message.enqueuedAt,
    });
  }

  getById(reviewId: string): Promise<ReviewJobRecord | null> {
    return Promise.resolve(this.jobs.get(reviewId) ?? null);
  }

  getInstallationStatus(_installationId: number): Promise<InstallationStatus | null> {
    return Promise.resolve('active');
  }

  transition(input: JobTransitionInput): Promise<TransitionResult> {
    const existing = this.jobs.get(input.reviewId);
    if (
      !existing ||
      existing.status !== input.from ||
      !canTransitionJobState(existing.status, input.to)
    ) {
      return Promise.resolve({ applied: false, reason: 'conflict' });
    }

    const updated: ReviewJobRecord = {
      ...existing,
      status: input.to,
      attemptCount: input.incrementAttempt ? existing.attemptCount + 1 : existing.attemptCount,
      updatedAt: input.updatedAt,
      ...(input.lastErrorCode !== undefined ? { lastErrorCode: input.lastErrorCode } : {}),
      ...(input.supersededBySha !== undefined ? { supersededBySha: input.supersededBySha } : {}),
    };
    this.jobs.set(input.reviewId, updated);
    return Promise.resolve({ applied: true, job: updated });
  }

  getPublication(reviewId: string, publicationVersion: string): Promise<PublicationRecord | null> {
    return Promise.resolve(this.publications.get(`${reviewId}#${publicationVersion}`) ?? null);
  }

  recordPublicationIfAbsent(record: PublicationRecord): Promise<'recorded' | 'already_published'> {
    const key = `${record.reviewId}#${record.publicationVersion}`;
    if (this.publications.has(key)) {
      return Promise.resolve('already_published');
    }
    this.publications.set(key, record);
    return Promise.resolve('recorded');
  }

  recordReplayMetadata(_input: RecordReplayMetadataInput): Promise<void> {
    return Promise.resolve();
  }
}

interface SimulatedWorkloadItem {
  readonly message: ReviewQueueMessage;
  readonly isDuplicateDelivery: boolean;
  readonly files: readonly ChangedFileRecord[];
  readonly vulnerableLine?: string | undefined;
}

async function runWithConcurrencyLimit<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<number> {
  let nextIndex = 0;
  let inFlight = 0;
  let maxObserved = 0;

  const runner = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const idx = nextIndex;
      nextIndex += 1;
      const item = items[idx];
      if (item === undefined) {
        continue;
      }

      inFlight += 1;
      if (inFlight > maxObserved) {
        maxObserved = inFlight;
      }
      try {
        await worker(item);
      } finally {
        inFlight -= 1;
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => runner()));
  return maxObserved;
}

function makeHexSha(seed: number): string {
  return seed.toString(16).padStart(40, 'a');
}

function buildMessageForCase(params: {
  installationId: number;
  repositoryId: number;
  pullNumber: number;
  headSha: string;
  deliverySuffix: string;
}): ReviewQueueMessage {
  const reviewId = buildReviewIdentity({
    installationId: params.installationId,
    repositoryId: params.repositoryId,
    pullNumber: params.pullNumber,
    headSha: params.headSha,
    reviewProfileVersion: '1.0.0',
  });
  return {
    reviewId,
    outboxId: `outbox#${reviewId}`,
    deliveryId: `del-${params.deliverySuffix}`,
    correlationId: `corr-${params.deliverySuffix}`,
    installationId: params.installationId,
    repositoryId: params.repositoryId,
    repositoryFullName: `org-${String(params.installationId)}/repo-${String(params.repositoryId)}`,
    pullNumber: params.pullNumber,
    headSha: params.headSha,
    baseSha: makeHexSha(99999),
    reviewProfileVersion: '1.0.0',
    enqueuedAt: '2026-12-16T00:00:00.000Z',
  };
}

describe('Capacity, burst, and emergency kill-switch verification (Section 16.7 & 19.4)', () => {
  it('completes 500+ distinct PRs plus revisions and duplicates within cost, latency, and zero-DLQ SLOs', async () => {
    const repository = new LoadTestRepository();
    const filesByRepoPr = new Map<string, readonly ChangedFileRecord[]>();
    const headShaByRepoPr = new Map<string, string>();
    const checkRunWrites: number[] = [];
    const reviewWrites: number[] = [];

    const initialWorkload: SimulatedWorkloadItem[] = [];
    const revisionWorkload: SimulatedWorkloadItem[] = [];

    // 520 distinct pull requests across 10 installations and 25 repositories
    for (let i = 1; i <= 520; i += 1) {
      const installationId = (i % 10) + 1;
      const repositoryId = (i % 25) + 100;
      const pullNumber = i;
      const headSha = makeHexSha(i);
      const isPython = i % 3 === 0;
      const hasStaticFinding = i % 5 === 0;

      const isMediumPr = i % 7 === 0;
      const isLargePr = i % 19 === 0;
      const fileCount = isLargePr ? 6 : isMediumPr ? 3 : 1;

      const changedFiles: ChangedFileRecord[] = Array.from({ length: fileCount }, (_, fIdx) => ({
        filename: isPython
          ? `app/mod_${String(i)}_${String(fIdx)}.py`
          : `src/mod_${String(i)}_${String(fIdx)}.ts`,
        status: 'modified',
        additions: 2,
        deletions: 0,
        patch: isPython
          ? hasStaticFinding && fIdx === 0
            ? `@@ -1,1 +1,2 @@\n def run(cmd):\n+    subprocess.run(cmd, shell=True)`
            : `@@ -1,1 +1,2 @@\n def safe_add(a, b):\n+    return a + b`
          : hasStaticFinding && fIdx === 0
            ? `@@ -1,1 +1,2 @@\n export function run(code: string) {\n+  return eval(code);\n }`
            : `@@ -1,1 +1,2 @@\n export const ok = (n: number) => {\n+  return n * 2;\n };`,
      }));

      const message = buildMessageForCase({
        installationId,
        repositoryId,
        pullNumber,
        headSha,
        deliverySuffix: `u-${String(i)}`,
      });
      repository.seed(message);

      const repoPrKey = `${message.repositoryFullName}#${String(pullNumber)}`;
      filesByRepoPr.set(repoPrKey, changedFiles);
      headShaByRepoPr.set(repoPrKey, headSha);

      initialWorkload.push({
        message,
        isDuplicateDelivery: false,
        files: changedFiles,
      });

      // Prepare 25 subsequent head-SHA revision updates on distinct PRs
      if (i <= 25) {
        const revSha = makeHexSha(10_000 + i);
        const revMessage = buildMessageForCase({
          installationId,
          repositoryId,
          pullNumber,
          headSha: revSha,
          deliverySuffix: `rev-${String(i)}`,
        });
        repository.seed(revMessage);

        revisionWorkload.push({
          message: revMessage,
          isDuplicateDelivery: false,
          files: changedFiles,
        });
      }

      // Add 15 duplicate SQS deliveries
      if (i > 25 && i <= 40) {
        initialWorkload.push({
          message: {
            ...message,
            deliveryId: `${message.deliveryId}-dup`,
          },
          isDuplicateDelivery: true,
          files: changedFiles,
        });
      }
    }

    // Add 10 skipped binary-only PRs
    for (let s = 1; s <= 10; s += 1) {
      const prNum = 900 + s;
      const headSha = makeHexSha(20_000 + s);
      const binFiles: ChangedFileRecord[] = [
        { filename: `assets/logo_${String(s)}.png`, status: 'added', additions: 0, deletions: 0 },
      ];
      const msg = buildMessageForCase({
        installationId: 2,
        repositoryId: 201,
        pullNumber: prNum,
        headSha,
        deliverySuffix: `skip-${String(s)}`,
      });
      repository.seed(msg);
      const repoPrKey = `${msg.repositoryFullName}#${String(prNum)}`;
      filesByRepoPr.set(repoPrKey, binFiles);
      headShaByRepoPr.set(repoPrKey, headSha);
      initialWorkload.push({ message: msg, isDuplicateDelivery: false, files: binFiles });
    }

    const fakeGitHub: GitHubClient = {
      getPullRequest: (ref) => {
        const key = `${ref.owner}/${ref.repo}#${String(ref.pullNumber)}`;
        const headSha = headShaByRepoPr.get(key) ?? makeHexSha(1);
        return Promise.resolve({
          number: ref.pullNumber,
          title: `PR #${String(ref.pullNumber)}`,
          body: null,
          state: 'open',
          draft: false,
          baseRef: 'main',
          baseSha: makeHexSha(99999),
          headRef: 'feat/load',
          headSha,
          authorLogin: 'load-user',
        });
      },
      getCurrentPullRequestHead: (ref) => {
        const key = `${ref.owner}/${ref.repo}#${String(ref.pullNumber)}`;
        return Promise.resolve({
          headSha: headShaByRepoPr.get(key) ?? makeHexSha(1),
          state: 'open',
        });
      },
      listChangedFiles: (ref) => {
        const key = `${ref.owner}/${ref.repo}#${String(ref.pullNumber)}`;
        return Promise.resolve([...(filesByRepoPr.get(key) ?? [])]);
      },
      getFileContent: () => Promise.resolve(null),
      createOrUpdateCheckRun: () => {
        checkRunWrites.push(1);
        return Promise.resolve({ checkRunId: checkRunWrites.length });
      },
      createPullRequestReview: () => {
        reviewWrites.push(1);
        return Promise.resolve({ reviewId: reviewWrites.length });
      },
    };

    const logger = createLogger({ level: 'error', sink: () => undefined });
    const staticAnalyzer = new HybridStaticAnalyzer({
      builtInAnalyzer: new BuiltInStaticAnalyzer({ logger }),
      logger,
    });
    const budgetTracker = new CostBudgetTracker({ maxWeeklyBudgetUsd: 150 });
    const reviewProvider = new OpenAIReviewProvider({
      apiKeyProvider: { getApiKey: () => Promise.resolve('sk-load-test-key') },
      model: 'gpt-4.1-mini',
      fetchFn: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              id: 'resp_load',
              status: 'completed',
              output_text: JSON.stringify({
                schema_version: '1.0',
                summary: 'Load simulation check.',
                abstained: false,
                abstention_reason: null,
                findings: [],
              }),
              usage: { input_tokens: 450, output_tokens: 60 },
            }),
            { status: 200 },
          ),
        ),
      logger,
    });

    const usageCostByReviewId = new Map<string, number>();
    const worker = new ReviewWorkerService({
      repository,
      pipeline: new DefaultReviewPipeline({
        githubClient: fakeGitHub,
        prContextService: new PrContextService({ githubClient: fakeGitHub, logger }),
        aiReviewService: new AiReviewService({
          staticAnalyzer,
          reviewProvider,
          budgetTracker,
          logger,
        }),
        findingValidationService: new FindingValidationService({
          resourceCatalogue: new CuratedLearningResourceCatalogue(),
          logger,
        }),
        publisher: new GitHubReviewPublisher({ githubClient: fakeGitHub, logger }),
        usageRecorder: {
          recordReviewUsage: (u) => {
            usageCostByReviewId.set(u.reviewId, u.usage.estimatedCostUsd);
            return Promise.resolve();
          },
        },
      }),
      logger,
      now: () => new Date('2026-12-16T04:00:00.000Z'),
    });

    const recorded: SimulatedPrJobRecord[] = [];

    const processItem = async (item: SimulatedWorkloadItem): Promise<void> => {
      const start = performance.now();
      const result = await worker.processBatch({
        Records: [{ messageId: item.message.deliveryId, body: JSON.stringify(item.message) }],
      });
      const latencyMs = performance.now() - start;
      expect(result.batchItemFailures).toEqual([]);

      const stored = await repository.getById(item.message.reviewId);
      recorded.push({
        installationId: item.message.installationId,
        repositoryId: item.message.repositoryId,
        pullNumber: item.message.pullNumber,
        headSha: item.message.headSha,
        outcome: stored?.status ?? 'FAILED_PERMANENT',
        latencyMs,
        estimatedCostUsd:
          stored?.status === 'SKIPPED' ? 0 : (usageCostByReviewId.get(item.message.reviewId) ?? 0),
        isDuplicateDelivery: item.isDuplicateDelivery,
      });
    };

    const initialMaxConcurrency = await runWithConcurrencyLimit(initialWorkload, 20, processItem);

    // Advance PR head SHAs for the 25 subsequent revision pushes and execute them
    for (const revItem of revisionWorkload) {
      const repoPrKey = `${revItem.message.repositoryFullName}#${String(revItem.message.pullNumber)}`;
      headShaByRepoPr.set(repoPrKey, revItem.message.headSha);
    }
    const revMaxConcurrency = await runWithConcurrencyLimit(revisionWorkload, 20, processItem);
    const maxObservedConcurrency = Math.max(initialMaxConcurrency, revMaxConcurrency);

    const report = computeCapacityReport(recorded, {
      maxObservedConcurrency,
      fairnessThrottledCount: 0,
    });

    expect(report.uniquePrsCompleted).toBe(520);
    expect(report.uniquePrsCompleted).toBeGreaterThanOrEqual(500);
    expect(report.revisionJobsCompleted).toBe(545);
    expect(report.revisionJobsCompleted).toBeGreaterThan(report.uniquePrsCompleted);
    expect(report.duplicateDeliveriesIgnored).toBe(15);
    expect(report.skippedJobs).toBe(10);
    expect(report.dlqCount).toBe(0);
    expect(report.maxObservedConcurrency).toBe(20);
    expect(report.averageCostPerCompletedPrUsd).toBeLessThanOrEqual(0.05);
    expect(report.totalEstimatedCostUsd).toBeLessThan(150);
    expect(report.p95LatencyMs).toBeLessThan(5000);
    // Duplicate redeliveries must never create extra GitHub Check Runs: 520 + 25 completed + 10 skipped neutral Check Runs = 555
    expect(checkRunWrites).toHaveLength(555);
  });

  it('absorbs a 50-PR burst through webhook ingestion and ReviewWorkerService with per-installation fairness limiting', async () => {
    const logger = createLogger({ level: 'error', sink: () => undefined });
    const webhookSecret = 'burst-test-secret-0123456789';
    const workerRepo = new LoadTestRepository();
    const enqueuedMessages: ReviewQueueMessage[] = [];
    const deliveredIds = new Set<string>();

    const webhookRepo: WebhookIngestionRepository = {
      getInstallationStatus: () => Promise.resolve('active'),
      upsertInstallation: () => Promise.resolve(),
      updateInstallationRepositories: () => Promise.resolve(),
      recordDeliveryOnly: (inp) => {
        if (deliveredIds.has(inp.deliveryId)) {
          return Promise.resolve('duplicate');
        }
        deliveredIds.add(inp.deliveryId);
        return Promise.resolve('recorded');
      },
      recordDeliveryAndEnqueueReview: (inp) => {
        if (deliveredIds.has(inp.deliveryId) || workerRepo.jobs.has(inp.reviewId)) {
          return Promise.resolve({
            status: 'duplicate',
            reviewId: inp.reviewId,
            outboxId: inp.outboxId,
          });
        }
        deliveredIds.add(inp.deliveryId);
        const msg: ReviewQueueMessage = {
          reviewId: inp.reviewId,
          outboxId: inp.outboxId,
          deliveryId: inp.deliveryId,
          correlationId: inp.correlationId,
          installationId: inp.installationId,
          repositoryId: inp.repositoryId,
          repositoryFullName: inp.repositoryFullName,
          pullNumber: inp.pullNumber,
          headSha: inp.headSha,
          baseSha: inp.baseSha,
          reviewProfileVersion: inp.reviewProfileVersion,
          enqueuedAt: inp.receivedAt,
        };
        workerRepo.seed(msg);
        enqueuedMessages.push(msg);
        return Promise.resolve({
          status: 'created',
          reviewId: inp.reviewId,
          outboxId: inp.outboxId,
        });
      },
      cancelPendingJobsForPullRequest: () => Promise.resolve(0),
    };

    const ingestion = new WebhookIngestionService({
      secretProvider: { getWebhookSecret: () => Promise.resolve(webhookSecret) },
      repository: webhookRepo,
      reviewProfileVersion: '1.0.0',
      logger,
      now: () => new Date('2026-12-16T04:00:00.000Z'),
    });

    const burstEvents = [
      ...Array.from({ length: 35 }, (_, idx) => ({ installationId: 9001, pullNumber: idx + 1 })),
      ...Array.from({ length: 15 }, (_, idx) => ({ installationId: 100 + idx, pullNumber: 1 })),
    ];

    const webhookLatencies: number[] = [];
    for (let i = 0; i < burstEvents.length; i += 1) {
      const event = burstEvents[i];
      if (!event) {
        continue;
      }
      const body = JSON.stringify({
        action: 'opened',
        number: event.pullNumber,
        installation: { id: event.installationId },
        repository: {
          id: event.installationId * 10,
          full_name: `org-${String(event.installationId)}/repo`,
        },
        pull_request: {
          number: event.pullNumber,
          draft: false,
          head: { sha: makeHexSha(50_000 + i), ref: 'feat/burst' },
          base: { sha: makeHexSha(60_000 + i), ref: 'main' },
        },
      });
      const sig = `sha256=${createHmac('sha256', webhookSecret).update(body).digest('hex')}`;
      const start = performance.now();
      const res = await ingestion.ingest({
        body,
        isBase64Encoded: false,
        headers: {
          'x-github-event': 'pull_request',
          'x-github-delivery': `burst-del-${String(i)}`,
          'x-hub-signature-256': sig,
        },
      });
      webhookLatencies.push(performance.now() - start);
      expect(res.statusCode).toBe(202);
    }

    webhookLatencies.sort((a, b) => a - b);
    const webhookP95 = webhookLatencies[Math.ceil(webhookLatencies.length * 0.95) - 1] ?? 0;
    expect(webhookP95).toBeLessThan(2000);
    expect(enqueuedMessages).toHaveLength(50);

    const limiter = new InstallationFairnessLimiter({
      maxPerWindow: 20,
      windowMs: 60 * 60 * 1000,
    });
    const fakeHeadByReview = new Map(enqueuedMessages.map((m) => [m.reviewId, m.headSha]));
    const worker = new ReviewWorkerService({
      repository: workerRepo,
      fairnessLimiter: limiter,
      pipeline: {
        checkPrFreshness: (m) =>
          Promise.resolve({
            fresh: true,
            currentHeadSha: fakeHeadByReview.get(m.reviewId) ?? m.headSha,
          }),
        fetchContext: () => Promise.resolve({ status: 'ready', context: {} }),
        analyze: () => Promise.resolve({ candidateFindingsCount: 0, analysis: {} }),
        validate: () =>
          Promise.resolve({
            validFindingsCount: 0,
            outcome: 'COMPLETED_NO_FINDINGS',
            validatedResult: {},
          }),
        publish: () => Promise.resolve({ outcome: 'COMPLETED_NO_FINDINGS', checkRunId: 1 }),
      },
      logger,
      now: () => new Date('2026-12-16T04:00:00.000Z'),
    });

    let noisyCompleted = 0;
    let noisyThrottled = 0;
    let normalCompleted = 0;

    await runWithConcurrencyLimit(enqueuedMessages, 10, async (msg) => {
      const res = await worker.processBatch({
        Records: [
          {
            messageId: msg.deliveryId,
            body: JSON.stringify(msg),
            attributes: { ApproximateReceiveCount: '1' },
          },
        ],
      });
      if (res.batchItemFailures.length > 0) {
        noisyThrottled += 1;
      } else if (msg.installationId === 9001) {
        noisyCompleted += 1;
      } else {
        normalCompleted += 1;
      }
    });

    expect(normalCompleted).toBe(15);
    expect(noisyCompleted).toBe(20);
    expect(noisyThrottled).toBe(15);
  });

  it('maintains bounded memory growth and zero DLQ accumulation over a sustained multi-wave soak', async () => {
    const logger = createLogger({ level: 'error', sink: () => undefined });
    const repo = new LoadTestRepository();
    const waveSize = 40;
    const waves = 4;
    const startHeapMb = process.memoryUsage().heapUsed / (1024 * 1024);

    const worker = new ReviewWorkerService({
      repository: repo,
      pipeline: {
        checkPrFreshness: (m) => Promise.resolve({ fresh: true, currentHeadSha: m.headSha }),
        fetchContext: () => Promise.resolve({ status: 'ready', context: {} }),
        analyze: () => Promise.resolve({ candidateFindingsCount: 0, analysis: {} }),
        validate: () =>
          Promise.resolve({
            validFindingsCount: 0,
            outcome: 'COMPLETED_NO_FINDINGS',
            validatedResult: {},
          }),
        publish: () => Promise.resolve({ outcome: 'COMPLETED_NO_FINDINGS', checkRunId: 99 }),
      },
      logger,
      now: () => new Date('2026-12-16T05:00:00.000Z'),
    });

    for (let wave = 0; wave < waves; wave += 1) {
      const waveMessages: ReviewQueueMessage[] = [];
      for (let i = 0; i < waveSize; i += 1) {
        const idx = 70_000 + wave * waveSize + i;
        const msg = buildMessageForCase({
          installationId: 500 + (i % 5),
          repositoryId: 5000 + (i % 5),
          pullNumber: idx,
          headSha: makeHexSha(idx),
          deliverySuffix: `soak-${String(wave)}-${String(i)}`,
        });
        repo.seed(msg);
        waveMessages.push(msg);
      }

      await runWithConcurrencyLimit(waveMessages, 10, async (msg) => {
        const result = await worker.processBatch({
          Records: [{ messageId: msg.deliveryId, body: JSON.stringify(msg) }],
        });
        expect(result.batchItemFailures).toEqual([]);
      });
    }

    const endHeapMb = process.memoryUsage().heapUsed / (1024 * 1024);
    expect(endHeapMb - startHeapMb).toBeLessThan(128);
    expect(repo.jobs.size).toBe(waveSize * waves);
    for (const job of repo.jobs.values()) {
      expect(job.status).toBe('COMPLETED_NO_FINDINGS');
    }
  });

  it('enforces AI, inline publication, and rolling weekly spend kill switches safely', async () => {
    const logger = createLogger({ level: 'error', sink: () => undefined });
    const staticAnalyzer = new HybridStaticAnalyzer({
      builtInAnalyzer: new BuiltInStaticAnalyzer({ logger }),
      logger,
    });

    const openAiFetchMock = vi.fn<typeof fetch>();
    const reviewProvider = new OpenAIReviewProvider({
      apiKeyProvider: { getApiKey: () => Promise.resolve('sk-kill-switch-test') },
      fetchFn: openAiFetchMock,
      logger,
    });

    const context: PreparedPullRequestContext = {
      ref: { installationId: 1, owner: 'acme', repo: 'app', pullNumber: 1 },
      snapshot: {
        number: 1,
        title: 'Test kill switch',
        body: null,
        state: 'open',
        draft: false,
        baseRef: 'main',
        baseSha: makeHexSha(1),
        headRef: 'feat/ks',
        headSha: makeHexSha(2),
        authorLogin: 'dev',
      },
      files: [
        {
          path: 'src/danger.ts',
          status: 'added',
          language: 'typescript',
          additions: 1,
          deletions: 0,
          patch: '@@ -0,0 +1,1 @@\n+export const run = (s: string) => eval(s);',
          parsedDiff: parseUnifiedDiffPatch(
            '@@ -0,0 +1,1 @@\n+export const run = (s: string) => eval(s);',
          ),
          surroundingContext: null,
          priorityScore: 90,
          estimatedTokens: 30,
        },
      ],
      skippedFiles: [],
      totalChangedLines: 1,
      totalEstimatedTokens: 30,
      isPartial: false,
      partialReasons: [],
    };

    // 1. AI kill switch disabled -> zero OpenAI API calls, static finding retained
    const aiDisabledService = new AiReviewService({
      staticAnalyzer,
      reviewProvider,
      aiAnalysisEnabled: false,
      logger,
    });
    const aiDisabledResult = await aiDisabledService.execute({
      reviewId: 'ks-1',
      correlationId: 'corr-ks-1',
      context,
    });
    expect(openAiFetchMock).not.toHaveBeenCalled();
    expect(aiDisabledResult.aiStatus).toBe('disabled_kill_switch');
    expect(aiDisabledResult.staticFindings).toHaveLength(1);

    // 2. Weekly spend cap exceeded -> zero OpenAI API calls, static finding retained
    const budgetTracker = new CostBudgetTracker({ maxWeeklyBudgetUsd: 1 });
    budgetTracker.recordCost(1.01);
    const budgetExceededService = new AiReviewService({
      staticAnalyzer,
      reviewProvider,
      budgetTracker,
      logger,
    });
    const budgetResult = await budgetExceededService.execute({
      reviewId: 'ks-2',
      correlationId: 'corr-ks-2',
      context,
    });
    expect(openAiFetchMock).not.toHaveBeenCalled();
    expect(budgetResult.aiStatus).toBe('skipped_budget');
    expect(budgetResult.partialReasons).toContain('weekly_budget_kill_switch');

    // 3. Inline publication kill switch -> Check Run only, zero PR reviews
    const createPullRequestReview = vi.fn();
    const createOrUpdateCheckRun = vi.fn().mockResolvedValue({ checkRunId: 301 });
    const validator = new FindingValidationService({
      resourceCatalogue: new CuratedLearningResourceCatalogue(),
      logger,
    });
    const validationResult = await validator.validateAndSelect({
      reviewId: 'ks-3',
      correlationId: 'corr-ks-3',
      context,
      candidateFindings: aiDisabledResult.candidateFindings,
      isPartialReview: true,
      abstained: false,
    });

    const publisher = new GitHubReviewPublisher({
      githubClient: {
        getPullRequest: vi.fn(),
        getCurrentPullRequestHead: vi.fn(),
        listChangedFiles: vi.fn(),
        getFileContent: vi.fn(),
        createOrUpdateCheckRun,
        createPullRequestReview,
      },
      inlinePublicationEnabled: false,
      logger,
    });
    const pubResult = await publisher.publishReview({
      ref: context.ref,
      headSha: context.snapshot.headSha,
      reviewId: 'ks-3',
      correlationId: 'corr-ks-3',
      reviewProfileVersion: '1.0.0',
      context,
      aiResult: aiDisabledResult,
      validationResult,
      outcome: 'PARTIAL',
    });

    expect(createPullRequestReview).not.toHaveBeenCalled();
    expect(pubResult.inlineCommentsPublished).toBe(0);
    expect(pubResult.inlineFallbackToSummary).toBe(true);
    expect(createOrUpdateCheckRun.mock.calls[0]?.[0]).toMatchObject({
      conclusion: 'neutral',
    });
  });
});
