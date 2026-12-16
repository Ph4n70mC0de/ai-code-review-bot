import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDbReviewJobRepository } from '../adapters/persistence/dynamodb-review-job.repository.js';
import type { ReviewPipeline } from '../application/review-orchestrator/ports.js';
import {
  ReviewWorkerService,
  type SqsBatchEvent,
} from '../application/review-orchestrator/review-worker.service.js';
import type { BatchResponse } from '../application/webhook/outbox-dispatcher.service.js';
import { loadBaseConfig } from '../shared/config.js';
import { createLogger } from '../shared/logger.js';

export type { SqsBatchEvent as SqsEvent } from '../application/review-orchestrator/review-worker.service.js';
export type { BatchResponse as SqsBatchResponse } from '../application/webhook/outbox-dispatcher.service.js';

export interface ReviewWorkerHandlerDeps {
  readonly workerService: Pick<ReviewWorkerService, 'processBatch'>;
}

function getRequiredEnv(name: string): string {
  const val = process.env[name];
  if (!val || val.trim().length === 0) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val.trim();
}

function createPendingPipelineStub(): ReviewPipeline {
  return {
    async checkPrFreshness(message) {
      return Promise.resolve({ fresh: true, currentHeadSha: message.headSha });
    },
    async fetchContext() {
      return Promise.resolve({
        status: 'skipped',
        reason: 'pipeline_pending_milestone_e',
      });
    },
    async analyze() {
      return Promise.resolve({ candidateFindingsCount: 0, analysis: null });
    },
    async validate() {
      return Promise.resolve({
        validFindingsCount: 0,
        outcome: 'COMPLETED_NO_FINDINGS',
        validatedResult: null,
      });
    },
    async publish(_input) {
      return Promise.resolve({ outcome: 'COMPLETED_NO_FINDINGS' });
    },
  };
}

let cachedDefaultHandler: ((event: SqsBatchEvent) => Promise<BatchResponse>) | null = null;

/**
 * Creates the SQS review worker handler with an injected ReviewWorkerService.
 */
export function createReviewWorkerHandler(
  deps: ReviewWorkerHandlerDeps,
): (event: SqsBatchEvent) => Promise<BatchResponse> {
  return async (event: SqsBatchEvent): Promise<BatchResponse> =>
    deps.workerService.processBatch(event);
}

function getDefaultHandler(): (event: SqsBatchEvent) => Promise<BatchResponse> {
  if (cachedDefaultHandler) {
    return cachedDefaultHandler;
  }

  const baseConfig = loadBaseConfig();
  const logger = createLogger({
    level: baseConfig.logLevel,
    baseContext: { component: 'review-worker', app_env: baseConfig.appEnv },
  });

  const docClient = DynamoDBDocumentClient.from(
    new DynamoDBClient({ region: baseConfig.awsRegion }),
  );
  const repository = new DynamoDbReviewJobRepository({
    docClient,
    tableName: getRequiredEnv('TABLE_NAME'),
  });

  const workerService = new ReviewWorkerService({
    repository,
    pipeline: createPendingPipelineStub(),
    logger,
  });

  cachedDefaultHandler = createReviewWorkerHandler({ workerService });
  return cachedDefaultHandler;
}

/**
 * AWS Lambda entrypoint for SQS review worker execution.
 */
export async function handler(event: SqsBatchEvent): Promise<BatchResponse> {
  return getDefaultHandler()(event);
}
