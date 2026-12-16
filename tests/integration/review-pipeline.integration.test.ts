import { describe, expect, it } from 'vitest';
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
import type { ReviewQueueMessage } from '../../src/application/webhook/ports.js';
import type { InstallationStatus } from '../../src/domain/installation/types.js';
import type {
  ChangedFileRecord,
  CheckRunInput,
  PullRequestReviewInput,
  PullRequestSnapshot,
} from '../../src/domain/review/context.types.js';
import { canTransitionJobState } from '../../src/domain/review/state-machine.js';
import type { PublicationRecord, ReviewJobRecord } from '../../src/domain/review/types.js';
import { AppError } from '../../src/shared/errors.js';
import { createLogger } from '../../src/shared/logger.js';

class InMemoryReviewJobRepository implements ReviewJobRepository {
  readonly jobs = new Map<string, ReviewJobRecord>();
  readonly publications = new Map<string, PublicationRecord>();
  readonly installations = new Map<number, InstallationStatus>();

  seedQueuedJob(message: ReviewQueueMessage): void {
    this.installations.set(message.installationId, 'active');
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

  getInstallationStatus(installationId: number): Promise<InstallationStatus | null> {
    return Promise.resolve(this.installations.get(installationId) ?? null);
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

interface FakeGitHubOptions {
  readonly headShasSequence?: readonly string[];
  readonly changedFiles: readonly ChangedFileRecord[];
  readonly fileContents?: Readonly<Record<string, string>>;
  readonly rejectReviewWith422?: boolean;
}

function createFakeGitHubClient(options: FakeGitHubOptions) {
  const headShas = [...(options.headShasSequence ?? ['abcdef1234567890abcdef1234567890abcdef12'])];
  let headLookupIndex = 0;
  const checkRuns: CheckRunInput[] = [];
  const prReviews: PullRequestReviewInput[] = [];
  let nextCheckRunId = 100;

  const client: GitHubClient = {
    getPullRequest: (ref) => {
      const currentSha = headShas[0] ?? 'missing';
      const snapshot: PullRequestSnapshot = {
        number: ref.pullNumber,
        title: 'Integration test PR',
        body: 'Implements feature safely',
        state: 'open',
        draft: false,
        baseRef: 'main',
        baseSha: '1111111111111111111111111111111111111111',
        headRef: 'feat/test',
        headSha: currentSha,
        authorLogin: 'contributor',
      };
      return Promise.resolve(snapshot);
    },
    getCurrentPullRequestHead: () => {
      const currentSha =
        headShas[Math.min(headLookupIndex, headShas.length - 1)] ?? headShas[0] ?? 'missing';
      headLookupIndex += 1;
      return Promise.resolve({ headSha: currentSha, state: 'open' });
    },
    listChangedFiles: () => Promise.resolve([...options.changedFiles]),
    getFileContent: (fileRef) => {
      const text = options.fileContents?.[fileRef.path];
      if (text === undefined) {
        return Promise.resolve(null);
      }
      return Promise.resolve({
        path: fileRef.path,
        content: text,
        sizeBytes: Buffer.byteLength(text, 'utf8'),
      });
    },
    createOrUpdateCheckRun: (input) => {
      checkRuns.push(input);
      const id = input.checkRunId ?? nextCheckRunId++;
      return Promise.resolve({ checkRunId: id });
    },
    createPullRequestReview: (input) => {
      if (options.rejectReviewWith422) {
        return Promise.reject(
          new AppError({
            code: 'PUBLICATION_FAILED',
            statusCode: 422,
            retryClass: 'permanent',
            message: 'Line could not be resolved on PR diff.',
          }),
        );
      }
      prReviews.push(input);
      return Promise.resolve({ reviewId: 8000 + prReviews.length });
    },
  };

  return { client, checkRuns, prReviews };
}

function buildIntegratedWorker(params: {
  githubClient: GitHubClient;
  fetchFn: typeof fetch;
  repository: InMemoryReviewJobRepository;
}): ReviewWorkerService {
  const logger = createLogger({ level: 'error', sink: () => undefined });
  const prContextService = new PrContextService({
    githubClient: params.githubClient,
    logger,
  });
  const staticAnalyzer = new HybridStaticAnalyzer({
    builtInAnalyzer: new BuiltInStaticAnalyzer({ logger }),
    logger,
  });
  const reviewProvider = new OpenAIReviewProvider({
    apiKeyProvider: { getApiKey: () => Promise.resolve('sk-integration-placeholder') },
    fetchFn: params.fetchFn,
    logger,
  });
  const aiReviewService = new AiReviewService({
    staticAnalyzer,
    reviewProvider,
    logger,
  });
  const findingValidationService = new FindingValidationService({
    resourceCatalogue: new CuratedLearningResourceCatalogue(),
    logger,
  });
  const publisher = new GitHubReviewPublisher({
    githubClient: params.githubClient,
    logger,
  });
  const pipeline = new DefaultReviewPipeline({
    githubClient: params.githubClient,
    prContextService,
    aiReviewService,
    findingValidationService,
    publisher,
  });

  return new ReviewWorkerService({
    repository: params.repository,
    pipeline,
    logger,
    now: () => new Date('2026-12-16T03:30:00.000Z'),
  });
}

function makeQueueMessage(reviewId: string, headSha: string): ReviewQueueMessage {
  return {
    reviewId,
    outboxId: `outbox#${reviewId}`,
    deliveryId: `del-${reviewId}`,
    correlationId: `corr-${reviewId}`,
    installationId: 101,
    repositoryId: 202,
    repositoryFullName: 'acme/widget',
    pullNumber: 15,
    headSha,
    baseSha: '1111111111111111111111111111111111111111',
    reviewProfileVersion: '1.0.0',
    enqueuedAt: '2026-12-16T03:25:00.000Z',
  };
}

describe('End-to-end review pipeline integration', () => {
  const headSha = 'abcdef1234567890abcdef1234567890abcdef12';

  it('publishes Check Run and deduplicated inline PR review and prevents duplicate SQS redeliveries', async () => {
    const repository = new InMemoryReviewJobRepository();
    const message = makeQueueMessage('rev-int-1', headSha);
    repository.seedQueuedJob(message);

    const fakeGitHub = createFakeGitHubClient({
      headShasSequence: [headSha],
      changedFiles: [
        {
          filename: 'src/db/query.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          patch: [
            '@@ -1,2 +1,3 @@',
            ' export async function findUser(db: any, id: string) {',
            '+  return db.query(`SELECT * FROM users WHERE id = ${id}`);',
            ' }',
          ].join('\n'),
        },
      ],
      fileContents: {
        'src/db/query.ts':
          'export async function findUser(db: any, id: string) {\n  return db.query(`SELECT * FROM users WHERE id = ${id}`);\n}',
      },
    });

    const aiFetch: typeof fetch = () =>
      Promise.resolve(
        new Response(
          JSON.stringify({
            id: 'resp_int_1',
            status: 'completed',
            output_text: JSON.stringify({
              schema_version: '1.0',
              summary: 'Detected one high-severity SQL injection risk.',
              abstained: false,
              abstention_reason: null,
              findings: [
                {
                  category: 'security',
                  severity: 'critical',
                  confidence: 0.96,
                  title: 'SQL injection via interpolated user ID',
                  path: 'src/db/query.ts',
                  line_start: 2,
                  line_end: 2,
                  side: 'RIGHT',
                  evidence: 'return db.query(`SELECT * FROM users WHERE id = ${id}`);',
                  problem: 'Untrusted id is interpolated into raw SQL text.',
                  impact: 'Attacker can alter query predicates and read all rows.',
                  recommendation: 'Bind id as a parameterized query placeholder.',
                  code_example: 'return db.query("SELECT * FROM users WHERE id = $1", [id]);',
                  cwe_id: 'CWE-89',
                  owasp_reference: 'A03:2021',
                  resource_ids: ['sql-injection-prevention', 'hallucinated-link-id'],
                  requires_human_confirmation: true,
                },
              ],
            }),
            usage: { input_tokens: 700, output_tokens: 180 },
          }),
          { status: 200 },
        ),
      );

    const worker = buildIntegratedWorker({
      githubClient: fakeGitHub.client,
      fetchFn: aiFetch,
      repository,
    });

    const firstBatch = await worker.processBatch({
      Records: [{ messageId: 'sqs-1', body: JSON.stringify(message) }],
    });

    expect(firstBatch.batchItemFailures).toEqual([]);
    expect((await repository.getById(message.reviewId))?.status).toBe('COMPLETED');
    expect(fakeGitHub.checkRuns).toHaveLength(1);
    expect(fakeGitHub.prReviews).toHaveLength(1);
    expect(fakeGitHub.prReviews[0]?.event).toBe('COMMENT');
    expect(fakeGitHub.prReviews[0]?.comments).toHaveLength(1);
    expect(fakeGitHub.prReviews[0]?.comments[0]?.body).toContain(
      'https://cheatsheetseries.owasp.org/cheatsheets/SQL_Injection_Prevention_Cheat_Sheet.html',
    );
    expect(fakeGitHub.prReviews[0]?.comments[0]?.body).not.toContain('hallucinated-link-id');

    // Duplicate SQS redelivery must produce zero new GitHub writes
    const redeliveryBatch = await worker.processBatch({
      Records: [{ messageId: 'sqs-2', body: JSON.stringify(message) }],
    });
    expect(redeliveryBatch.batchItemFailures).toEqual([]);
    expect(fakeGitHub.checkRuns).toHaveLength(1);
    expect(fakeGitHub.prReviews).toHaveLength(1);
  });

  it('publishes COMPLETED_NO_FINDINGS Check Run with zero PR review comments for clean PRs', async () => {
    const repository = new InMemoryReviewJobRepository();
    const message = makeQueueMessage('rev-int-2', headSha);
    repository.seedQueuedJob(message);

    const fakeGitHub = createFakeGitHubClient({
      changedFiles: [
        {
          filename: 'src/math.ts',
          status: 'added',
          additions: 1,
          deletions: 0,
          patch: '@@ -0,0 +1,1 @@\n+export const sum = (a: number, b: number): number => a + b;',
        },
      ],
    });

    const worker = buildIntegratedWorker({
      githubClient: fakeGitHub.client,
      repository,
      fetchFn: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              id: 'resp_clean',
              status: 'completed',
              output_text: JSON.stringify({
                schema_version: '1.0',
                summary: 'No actionable issues identified.',
                abstained: false,
                abstention_reason: null,
                findings: [],
              }),
              usage: { input_tokens: 300, output_tokens: 50 },
            }),
            { status: 200 },
          ),
        ),
    });

    const batch = await worker.processBatch({
      Records: [{ messageId: 'sqs-clean', body: JSON.stringify(message) }],
    });

    expect(batch.batchItemFailures).toEqual([]);
    expect((await repository.getById(message.reviewId))?.status).toBe('COMPLETED_NO_FINDINGS');
    expect(fakeGitHub.checkRuns).toHaveLength(1);
    expect(fakeGitHub.checkRuns[0]?.conclusion).toBe('success');
    expect(fakeGitHub.prReviews).toHaveLength(0);
  });

  it('marks stale job SUPERSEDED without publishing when PR head SHA changes mid-review', async () => {
    const repository = new InMemoryReviewJobRepository();
    const message = makeQueueMessage('rev-int-3', headSha);
    repository.seedQueuedJob(message);

    const fakeGitHub = createFakeGitHubClient({
      headShasSequence: [headSha, '9999999999999999999999999999999999999999'],
      changedFiles: [
        {
          filename: 'src/math.ts',
          status: 'added',
          additions: 1,
          deletions: 0,
          patch: '@@ -0,0 +1,1 @@\n+export const ok = true;',
        },
      ],
    });

    const worker = buildIntegratedWorker({
      githubClient: fakeGitHub.client,
      repository,
      fetchFn: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              id: 'resp_stale',
              status: 'completed',
              output_text: JSON.stringify({
                schema_version: '1.0',
                summary: 'Clean.',
                abstained: false,
                abstention_reason: null,
                findings: [],
              }),
              usage: { input_tokens: 200, output_tokens: 30 },
            }),
            { status: 200 },
          ),
        ),
    });

    const batch = await worker.processBatch({
      Records: [{ messageId: 'sqs-stale', body: JSON.stringify(message) }],
    });

    expect(batch.batchItemFailures).toEqual([]);
    const job = await repository.getById(message.reviewId);
    expect(job?.status).toBe('SUPERSEDED');
    expect(job?.supersededBySha).toBe('9999999999999999999999999999999999999999');
    expect(fakeGitHub.checkRuns).toHaveLength(0);
    expect(fakeGitHub.prReviews).toHaveLength(0);
  });

  it('falls back to PARTIAL deterministic Check Run when OpenAI returns HTTP 503', async () => {
    const repository = new InMemoryReviewJobRepository();
    const message = makeQueueMessage('rev-int-4', headSha);
    repository.seedQueuedJob(message);

    const fakeGitHub = createFakeGitHubClient({
      changedFiles: [
        {
          filename: 'src/eval.ts',
          status: 'added',
          additions: 1,
          deletions: 0,
          patch: '@@ -0,0 +1,1 @@\n+export const run = (x: string) => eval(x);',
        },
      ],
    });

    const worker = buildIntegratedWorker({
      githubClient: fakeGitHub.client,
      repository,
      fetchFn: () => Promise.resolve(new Response('OpenAI outage', { status: 503 })),
    });

    const batch = await worker.processBatch({
      Records: [{ messageId: 'sqs-outage', body: JSON.stringify(message) }],
    });

    expect(batch.batchItemFailures).toEqual([]);
    expect((await repository.getById(message.reviewId))?.status).toBe('PARTIAL');
    expect(fakeGitHub.checkRuns).toHaveLength(1);
    expect(fakeGitHub.checkRuns[0]?.conclusion).toBe('neutral');
    expect(String(fakeGitHub.checkRuns[0]?.text)).toContain('ai_provider_unavailable');
    expect(fakeGitHub.prReviews).toHaveLength(1);
  });

  it('updates Check Run in-place as PARTIAL when GitHub rejects inline comments with HTTP 422', async () => {
    const repository = new InMemoryReviewJobRepository();
    const message = makeQueueMessage('rev-int-5', headSha);
    repository.seedQueuedJob(message);

    const fakeGitHub = createFakeGitHubClient({
      rejectReviewWith422: true,
      changedFiles: [
        {
          filename: 'src/eval.ts',
          status: 'added',
          additions: 1,
          deletions: 0,
          patch: '@@ -0,0 +1,1 @@\n+export const run = (x: string) => eval(x);',
        },
      ],
    });

    const worker = buildIntegratedWorker({
      githubClient: fakeGitHub.client,
      repository,
      fetchFn: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              id: 'resp_422',
              status: 'completed',
              output_text: JSON.stringify({
                schema_version: '1.0',
                summary: 'Found dynamic eval risk.',
                abstained: false,
                abstention_reason: null,
                findings: [],
              }),
              usage: { input_tokens: 250, output_tokens: 40 },
            }),
            { status: 200 },
          ),
        ),
    });

    const batch = await worker.processBatch({
      Records: [{ messageId: 'sqs-422', body: JSON.stringify(message) }],
    });

    expect(batch.batchItemFailures).toEqual([]);
    expect((await repository.getById(message.reviewId))?.status).toBe('PARTIAL');
    expect(fakeGitHub.checkRuns).toHaveLength(2);
    expect(String(fakeGitHub.checkRuns[1]?.text)).toContain(
      'inline_comments_rejected_422_fallback_to_summary',
    );
    expect(fakeGitHub.prReviews).toHaveLength(0);
  });
});
