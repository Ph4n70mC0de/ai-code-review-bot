import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SQSClient } from '@aws-sdk/client-sqs';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDbWebhookRepository } from '../adapters/persistence/dynamodb-webhook.repository.js';
import { SqsReviewQueuePublisher } from '../adapters/queue/sqs-review-queue.publisher.js';
import {
  type BatchResponse,
  type DynamoDbStreamBatchEvent,
  OutboxDispatcherService,
} from '../application/webhook/outbox-dispatcher.service.js';
import { loadBaseConfig } from '../shared/config.js';
import { createLogger } from '../shared/logger.js';

export type {
  BatchItemFailure,
  BatchResponse,
  DynamoDbStreamBatchEvent as DynamoDbStreamEvent,
} from '../application/webhook/outbox-dispatcher.service.js';

export interface OutboxDispatcherHandlerDeps {
  readonly dispatcherService: Pick<OutboxDispatcherService, 'dispatchBatch'>;
}

function getRequiredEnv(name: string): string {
  const val = process.env[name];
  if (!val || val.trim().length === 0) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val.trim();
}

let cachedDefaultHandler: ((event: DynamoDbStreamBatchEvent) => Promise<BatchResponse>) | null =
  null;

/**
 * Creates a DynamoDB Stream outbox dispatcher handler with injected service.
 */
export function createOutboxDispatcherHandler(
  deps: OutboxDispatcherHandlerDeps,
): (event: DynamoDbStreamBatchEvent) => Promise<BatchResponse> {
  return async (event: DynamoDbStreamBatchEvent): Promise<BatchResponse> =>
    deps.dispatcherService.dispatchBatch(event);
}

function getDefaultHandler(): (event: DynamoDbStreamBatchEvent) => Promise<BatchResponse> {
  if (cachedDefaultHandler) {
    return cachedDefaultHandler;
  }

  const baseConfig = loadBaseConfig();
  const logger = createLogger({
    level: baseConfig.logLevel,
    baseContext: { component: 'outbox-dispatcher', app_env: baseConfig.appEnv },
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

  const dispatcherService = new OutboxDispatcherService({
    publisher,
    outboxRepository,
    logger,
  });

  cachedDefaultHandler = createOutboxDispatcherHandler({ dispatcherService });
  return cachedDefaultHandler;
}

/**
 * AWS Lambda entrypoint for DynamoDB Stream outbox dispatch to SQS.
 */
export async function handler(event: DynamoDbStreamBatchEvent): Promise<BatchResponse> {
  return getDefaultHandler()(event);
}
