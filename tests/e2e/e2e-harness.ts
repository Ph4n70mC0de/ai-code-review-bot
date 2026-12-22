import { randomUUID } from 'node:crypto';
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
import {
  DEFAULT_PR_CONTEXT_BUDGET,
  type PrContextBudgetPolicy,
  PrContextService,
} from '../../src/application/review-orchestrator/pr-context.service.js';
import { ReviewWorkerService } from '../../src/application/review-orchestrator/review-worker.service.js';
import {
  type BatchResponse,
  type DynamoDbStreamRecord,
  OutboxDispatcherService,
} from '../../src/application/webhook/outbox-dispatcher.service.js';
import type {
  CancelPullRequestJobsInput,
  EnqueueReviewInput,
  OutboxRepository,
  PendingOutboxItem,
  RecordDeliveryAndEnqueueResult,
  RecordDeliveryOnlyInput,
  ReviewQueueMessage,
  UpdateInstallationRepositoriesInput,
  WebhookIngestionRepository,
} from '../../src/application/webhook/ports.js';
import { computeGitHubSignature256 } from '../../src/application/webhook/signature.js';
import { WebhookIngestionService } from '../../src/application/webhook/webhook-ingestion.service.js';
import type {
  InstallationRecord,
  InstallationStatus,
  RepositoryInstallationRef,
} from '../../src/domain/installation/types.js';
import type {
  ChangedFileRecord,
  CheckRunInput,
  PullRequestReviewInput,
  PullRequestSnapshot,
} from '../../src/domain/review/context.types.js';
import { canTransitionJobState } from '../../src/domain/review/state-machine.js';
import type { PublicationRecord, ReviewJobRecord } from '../../src/domain/review/types.js';
import {
  type HttpApiGatewayEventV2,
  type HttpApiGatewayResultV2,
  createWebhookHandler,
} from '../../src/handlers/webhook.handler.js';
import { AppError } from '../../src/shared/errors.js';
import { createLogger } from '../../src/shared/logger.js';

export const E2E_WEBHOOK_SECRET = 'e2e-test-webhook-secret-value';
export const E2E_OPENAI_KEY = 'sk-e2e-test-key-value';

export class InMemoryPlatformRepository
  implements WebhookIngestionRepository, OutboxRepository, ReviewJobRepository
{
  readonly deliveries = new Map<string, { eventType: string; action: string }>();
  readonly installations = new Map<number, InstallationRecord>();
  readonly installationRepos = new Map<number, Map<number, RepositoryInstallationRef>>();
  readonly jobs = new Map<string, ReviewJobRecord>();
  readonly outbox = new Map<
    string,
    { message: ReviewQueueMessage; createdAt: string; dispatchedAt?: string; attemptCount: number }
  >();
  readonly pendingStreamRecords: DynamoDbStreamRecord[] = [];
  readonly publications = new Map<string, PublicationRecord>();
  readonly replayAudit: RecordReplayMetadataInput[] = [];

  getInstallationStatus(installationId: number): Promise<InstallationStatus | null> {
    return Promise.resolve(this.installations.get(installationId)?.status ?? null);
  }

  upsertInstallation(record: InstallationRecord): Promise<void> {
    this.installations.set(record.installationId, record);
    return Promise.resolve();
  }

  updateInstallationRepositories(input: UpdateInstallationRepositoriesInput): Promise<void> {
    const repoMap =
      this.installationRepos.get(input.installationId) ??
      new Map<number, RepositoryInstallationRef>();
    for (const repo of input.added) {
      repoMap.set(repo.repositoryId, repo);
    }
    for (const repo of input.removed) {
      repoMap.delete(repo.repositoryId);
    }
    this.installationRepos.set(input.installationId, repoMap);
    return Promise.resolve();
  }

  recordDeliveryOnly(input: RecordDeliveryOnlyInput): Promise<'recorded' | 'duplicate'> {
    if (this.deliveries.has(input.deliveryId)) {
      return Promise.resolve('duplicate');
    }
    this.deliveries.set(input.deliveryId, {
      eventType: input.eventType,
      action: input.action,
    });
    return Promise.resolve('recorded');
  }

  recordDeliveryAndEnqueueReview(
    input: EnqueueReviewInput,
  ): Promise<RecordDeliveryAndEnqueueResult> {
    if (this.deliveries.has(input.deliveryId)) {
      return Promise.resolve({
        status: 'duplicate',
        reviewId: input.reviewId,
        outboxId: input.outboxId,
      });
    }

    this.deliveries.set(input.deliveryId, {
      eventType: input.eventType,
      action: input.action,
    });

    if (this.jobs.has(input.reviewId)) {
      return Promise.resolve({
        status: 'duplicate',
        reviewId: input.reviewId,
        outboxId: input.outboxId,
      });
    }

    this.jobs.set(input.reviewId, {
      reviewId: input.reviewId,
      deliveryId: input.deliveryId,
      correlationId: input.correlationId,
      installationId: input.installationId,
      repositoryId: input.repositoryId,
      repositoryFullName: input.repositoryFullName,
      pullNumber: input.pullNumber,
      headSha: input.headSha,
      baseSha: input.baseSha,
      reviewProfileVersion: input.reviewProfileVersion,
      status: 'QUEUED',
      attemptCount: 0,
      createdAt: input.receivedAt,
      updatedAt: input.receivedAt,
    });

    const queueMessage: ReviewQueueMessage = {
      reviewId: input.reviewId,
      outboxId: input.outboxId,
      deliveryId: input.deliveryId,
      correlationId: input.correlationId,
      installationId: input.installationId,
      repositoryId: input.repositoryId,
      repositoryFullName: input.repositoryFullName,
      pullNumber: input.pullNumber,
      headSha: input.headSha,
      baseSha: input.baseSha,
      reviewProfileVersion: input.reviewProfileVersion,
      enqueuedAt: input.receivedAt,
    };

    this.outbox.set(input.outboxId, {
      message: queueMessage,
      createdAt: input.receivedAt,
      attemptCount: 0,
    });

    this.pendingStreamRecords.push({
      eventID: `stream-${randomUUID()}`,
      eventName: 'INSERT',
      dynamodb: {
        NewImage: {
          entityType: { S: 'OUTBOX' },
          reviewId: { S: queueMessage.reviewId },
          outboxId: { S: queueMessage.outboxId },
          deliveryId: { S: queueMessage.deliveryId },
          correlationId: { S: queueMessage.correlationId },
          installationId: { N: String(queueMessage.installationId) },
          repositoryId: { N: String(queueMessage.repositoryId) },
          repositoryFullName: { S: queueMessage.repositoryFullName },
          pullNumber: { N: String(queueMessage.pullNumber) },
          headSha: { S: queueMessage.headSha },
          baseSha: { S: queueMessage.baseSha },
          reviewProfileVersion: { S: queueMessage.reviewProfileVersion },
          enqueuedAt: { S: queueMessage.enqueuedAt },
        },
      },
    });

    return Promise.resolve({
      status: 'created',
      reviewId: input.reviewId,
      outboxId: input.outboxId,
    });
  }

  cancelPendingJobsForPullRequest(input: CancelPullRequestJobsInput): Promise<number> {
    let cancelled = 0;
    for (const [reviewId, job] of this.jobs.entries()) {
      if (
        job.installationId === input.installationId &&
        job.repositoryId === input.repositoryId &&
        job.pullNumber === input.pullNumber &&
        job.status === 'QUEUED'
      ) {
        this.jobs.set(reviewId, {
          ...job,
          status: 'CANCELLED',
          lastErrorCode: input.reason,
          updatedAt: input.updatedAt,
        });
        cancelled += 1;
      }
    }
    return Promise.resolve(cancelled);
  }

  markDispatched(outboxId: string, dispatchedAt: string): Promise<void> {
    const existing = this.outbox.get(outboxId);
    if (existing) {
      this.outbox.set(outboxId, {
        ...existing,
        dispatchedAt,
      });
    }
    return Promise.resolve();
  }

  incrementAttempt(outboxId: string, _attemptedAt: string): Promise<void> {
    const existing = this.outbox.get(outboxId);
    if (existing) {
      this.outbox.set(outboxId, {
        ...existing,
        attemptCount: existing.attemptCount + 1,
      });
    }
    return Promise.resolve();
  }

  listPendingOutboxItems(createdBeforeIso: string, limit: number): Promise<PendingOutboxItem[]> {
    const items: PendingOutboxItem[] = [];
    for (const [outboxId, entry] of this.outbox.entries()) {
      if (entry.dispatchedAt === undefined && entry.createdAt <= createdBeforeIso) {
        items.push({
          outboxId,
          createdAt: entry.createdAt,
          attemptCount: entry.attemptCount,
          message: entry.message,
        });
      }
      if (items.length >= limit) {
        break;
      }
    }
    return Promise.resolve(items);
  }

  getById(reviewId: string): Promise<ReviewJobRecord | null> {
    return Promise.resolve(this.jobs.get(reviewId) ?? null);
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

  recordReplayMetadata(input: RecordReplayMetadataInput): Promise<void> {
    this.replayAudit.push(input);
    return Promise.resolve();
  }
}

export interface MutableFakeGitHubState {
  headShaSequence: string[];
  prState: 'open' | 'closed';
  changedFiles: ChangedFileRecord[];
  fileContents: Record<string, string>;
  transientThrottlesRemaining: number;
  baseSha: string;
}

export interface E2EHarnessOptions {
  readonly githubState?: Partial<MutableFakeGitHubState>;
  readonly openAiFetchFn?: typeof fetch;
  readonly contextBudgetPolicy?: PrContextBudgetPolicy;
  readonly maxQueueReceiveCount?: number;
}

export interface QueuedSqsEnvelope {
  readonly messageId: string;
  readonly message: ReviewQueueMessage;
  receiveCount: number;
}

export class E2EPlatformHarness {
  readonly repository = new InMemoryPlatformRepository();
  readonly sqsQueue: QueuedSqsEnvelope[] = [];
  readonly dlqMessages: QueuedSqsEnvelope[] = [];
  readonly checkRuns: CheckRunInput[] = [];
  readonly prReviews: PullRequestReviewInput[] = [];
  readonly githubState: MutableFakeGitHubState;

  private readonly webhookHandler: (
    event: HttpApiGatewayEventV2,
  ) => Promise<HttpApiGatewayResultV2>;
  private readonly outboxDispatcher: OutboxDispatcherService;
  private readonly reviewWorker: ReviewWorkerService;
  private readonly maxQueueReceiveCount: number;
  private headLookupIndex = 0;
  private nextCheckRunId = 500;
  private nextReviewId = 900;

  constructor(options: E2EHarnessOptions = {}) {
    const logger = createLogger({ level: 'error', sink: () => undefined });
    this.maxQueueReceiveCount = options.maxQueueReceiveCount ?? 3;
    this.githubState = {
      headShaSequence: options.githubState?.headShaSequence ?? [
        'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      ],
      prState: options.githubState?.prState ?? 'open',
      changedFiles: options.githubState?.changedFiles ?? [],
      fileContents: options.githubState?.fileContents ?? {},
      transientThrottlesRemaining: options.githubState?.transientThrottlesRemaining ?? 0,
      baseSha: options.githubState?.baseSha ?? '1111111111111111111111111111111111111111',
    };

    const ingestionService = new WebhookIngestionService({
      secretProvider: {
        getWebhookSecret: () => Promise.resolve(E2E_WEBHOOK_SECRET),
      },
      repository: this.repository,
      reviewProfileVersion: '1.0.0',
      logger,
    });

    this.webhookHandler = createWebhookHandler({ ingestionService, logger });

    this.outboxDispatcher = new OutboxDispatcherService({
      publisher: {
        publish: (message) => {
          this.sqsQueue.push({
            messageId: `sqs-${randomUUID()}`,
            message,
            receiveCount: 0,
          });
          return Promise.resolve();
        },
      },
      outboxRepository: this.repository,
      logger,
    });

    const githubClient = this.buildFakeGitHubClient();

    const prContextService = new PrContextService({
      githubClient,
      logger,
      budgetPolicy: options.contextBudgetPolicy ?? DEFAULT_PR_CONTEXT_BUDGET,
    });

    const reviewProvider = new OpenAIReviewProvider({
      apiKeyProvider: {
        getApiKey: () => Promise.resolve(E2E_OPENAI_KEY),
      },
      fetchFn:
        options.openAiFetchFn ??
        (() =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                id: 'resp_e2e_default',
                status: 'completed',
                output_text: JSON.stringify({
                  schema_version: '1.0',
                  summary: 'No issues detected in this pull request.',
                  abstained: false,
                  abstention_reason: null,
                  findings: [],
                }),
                usage: { input_tokens: 200, output_tokens: 60 },
              }),
              { status: 200 },
            ),
          )),
      logger,
    });

    const aiReviewService = new AiReviewService({
      staticAnalyzer: new HybridStaticAnalyzer({
        builtInAnalyzer: new BuiltInStaticAnalyzer({ logger }),
        logger,
      }),
      reviewProvider,
      logger,
    });

    const findingValidationService = new FindingValidationService({
      resourceCatalogue: new CuratedLearningResourceCatalogue(),
      logger,
    });

    const publisher = new GitHubReviewPublisher({
      githubClient,
      logger,
    });

    const pipeline = new DefaultReviewPipeline({
      githubClient,
      prContextService,
      aiReviewService,
      findingValidationService,
      publisher,
    });

    this.reviewWorker = new ReviewWorkerService({
      repository: this.repository,
      pipeline,
      logger,
    });
  }

  private buildFakeGitHubClient(): GitHubClient {
    const consumeThrottleIfConfigured = (): void => {
      if (this.githubState.transientThrottlesRemaining > 0) {
        this.githubState.transientThrottlesRemaining -= 1;
        throw new AppError({
          code: 'GITHUB_RATE_LIMITED',
          message: 'Simulated GitHub secondary rate limit (HTTP 429)',
          statusCode: 429,
          retryClass: 'retryable',
          retryAfterSeconds: 5,
        });
      }
    };

    return {
      getPullRequest: (ref) => {
        consumeThrottleIfConfigured();
        const sha = this.githubState.headShaSequence[0] ?? 'missing';
        const snapshot: PullRequestSnapshot = {
          number: ref.pullNumber,
          title: 'E2E Test Pull Request',
          body: 'Automated E2E verification scenario',
          state: this.githubState.prState,
          draft: false,
          baseRef: 'main',
          baseSha: this.githubState.baseSha,
          headRef: 'feat/e2e',
          headSha: sha,
          authorLogin: 'contributor',
        };
        return Promise.resolve(snapshot);
      },
      getCurrentPullRequestHead: () => {
        consumeThrottleIfConfigured();
        const sha =
          this.githubState.headShaSequence[
            Math.min(this.headLookupIndex, this.githubState.headShaSequence.length - 1)
          ] ?? 'missing';
        this.headLookupIndex += 1;
        return Promise.resolve({
          headSha: sha,
          state: this.githubState.prState,
        });
      },
      listChangedFiles: () => {
        consumeThrottleIfConfigured();
        return Promise.resolve([...this.githubState.changedFiles]);
      },
      getFileContent: (fileRef) => {
        const text = this.githubState.fileContents[fileRef.path];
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
        consumeThrottleIfConfigured();
        this.checkRuns.push(input);
        const checkRunId = input.checkRunId ?? this.nextCheckRunId++;
        return Promise.resolve({ checkRunId });
      },
      createPullRequestReview: (input) => {
        consumeThrottleIfConfigured();
        this.prReviews.push(input);
        return Promise.resolve({ reviewId: this.nextReviewId++ });
      },
    };
  }

  async sendSignedWebhook(
    eventType: string,
    payload: unknown,
    deliveryId: string = `del-${randomUUID()}`,
  ): Promise<HttpApiGatewayResultV2> {
    const body = JSON.stringify(payload);
    const signature = computeGitHubSignature256(Buffer.from(body, 'utf8'), E2E_WEBHOOK_SECRET);
    return this.webhookHandler({
      rawPath: '/webhooks/github',
      requestContext: { http: { method: 'POST', path: '/webhooks/github' } },
      headers: {
        'content-type': 'application/json',
        'x-github-event': eventType,
        'x-github-delivery': deliveryId,
        'x-hub-signature-256': signature,
      },
      body,
      isBase64Encoded: false,
    });
  }

  async requestHealth(): Promise<HttpApiGatewayResultV2> {
    return this.webhookHandler({
      rawPath: '/health',
      requestContext: { http: { method: 'GET', path: '/health' } },
    });
  }

  async drainOutbox(): Promise<BatchResponse> {
    const records = this.repository.pendingStreamRecords.splice(
      0,
      this.repository.pendingStreamRecords.length,
    );
    if (records.length === 0) {
      return { batchItemFailures: [] };
    }
    return this.outboxDispatcher.dispatchBatch({ Records: records });
  }

  async processNextQueueBatch(): Promise<{
    processed: number;
    failedMessageIds: readonly string[];
  }> {
    const batch = this.sqsQueue.splice(0, this.sqsQueue.length);
    if (batch.length === 0) {
      return { processed: 0, failedMessageIds: [] };
    }

    for (const envelope of batch) {
      envelope.receiveCount += 1;
    }

    const response = await this.reviewWorker.processBatch({
      Records: batch.map((item) => ({
        messageId: item.messageId,
        body: JSON.stringify(item.message),
      })),
    });

    const failedIds = new Set(response.batchItemFailures.map((f) => f.itemIdentifier));
    for (const envelope of batch) {
      if (failedIds.has(envelope.messageId)) {
        if (envelope.receiveCount >= this.maxQueueReceiveCount) {
          this.dlqMessages.push(envelope);
        } else {
          this.sqsQueue.push(envelope);
        }
      }
    }

    return {
      processed: batch.length,
      failedMessageIds: [...failedIds],
    };
  }

  async runUntilDrained(maxRounds = 10): Promise<void> {
    for (let round = 0; round < maxRounds; round += 1) {
      await this.drainOutbox();
      if (this.sqsQueue.length === 0) {
        break;
      }
      await this.processNextQueueBatch();
    }
  }
}
