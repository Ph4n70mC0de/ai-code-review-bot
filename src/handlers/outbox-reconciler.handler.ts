import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SQSClient } from '@aws-sdk/client-sqs';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDbWebhookRepository } from '../adapters/persistence/dynamodb-webhook.repository.js';
import { SqsReviewQueuePublisher } from '../adapters/queue/sqs-review-queue.publisher.js';
import {
  OutboxReconcilerService,
  type ReconcileSummary,
} from '../application/webhook/outbox-reconciler.service.js';
import { loadBaseConfig } from '../shared/config.js';
import { createLogger } from '../shared/logger.js';
import { createMetricsEmitter } from '../shared/metrics.js';

export type ReconcilerResult = ReconcileSummary;

export interface OutboxReconcilerHandlerDeps {
  readonly reconcilerService: Pick<OutboxReconcilerService, 'reconcile'>;
}

function getRequiredEnv(name: string): string {
  const val = process.env[name];
  if (!val || val.trim().length === 0) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val.trim();
}

let cachedDefaultHandler: (() => Promise<ReconcilerResult>) | null = null;

/**
 * Creates a scheduled outbox reconciler handler with injected service.
 */
export function createOutboxReconcilerHandler(
  deps: OutboxReconcilerHandlerDeps,
): () => Promise<ReconcilerResult> {
  return async (): Promise<ReconcilerResult> => deps.reconcilerService.reconcile();
}

function getDefaultHandler(): () => Promise<ReconcilerResult> {
  if (cachedDefaultHandler) {
    return cachedDefaultHandler;
  }

  const baseConfig = loadBaseConfig();
  const logger = createLogger({
    level: baseConfig.logLevel,
    baseContext: { component: 'outbox-reconciler', app_env: baseConfig.appEnv },
  });

  const docClient = DynamoDBDocumentClient.from(
    new DynamoDBClient({ region: baseConfig.awsRegion }),
  );
  const outboxRepository = new DynamoDbWebhookRepository({
    docClient,
    tableName: getRequiredEnv('TABLE_NAME'),
  });
  const publisher = new SqsReviewQueuePublisher({
    sqsClient: new SQSClient({ region: baseConfig.awsRegion }),
    queueUrl: getRequiredEnv('REVIEW_QUEUE_URL'),
  });

  const metrics = createMetricsEmitter({ environment: baseConfig.appEnv });
  const reconcilerService = new OutboxReconcilerService({
    outboxRepository,
    publisher,
    logger,
    metrics,
  });

  cachedDefaultHandler = createOutboxReconcilerHandler({ reconcilerService });
  return cachedDefaultHandler;
}

/**
 * AWS Lambda entrypoint for scheduled outbox reconciliation.
 */
export async function handler(): Promise<ReconcilerResult> {
  return getDefaultHandler()();
}
