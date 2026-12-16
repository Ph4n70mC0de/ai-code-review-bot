import { createCorrelationId, createLogger } from '../shared/logger.js';

export interface DynamoDbStreamEvent {
  Records?: Array<{ eventID?: string | undefined }>;
}

export interface BatchItemFailure {
  itemIdentifier: string;
}

export interface BatchResponse {
  batchItemFailures: BatchItemFailure[];
}

const logger = createLogger({ baseContext: { component: 'outbox-dispatcher' } });

/**
 * Milestone B entrypoint for DynamoDB Stream outbox dispatch to SQS.
 */
export async function handler(event: DynamoDbStreamEvent): Promise<BatchResponse> {
  const correlationId = createCorrelationId();
  logger.info('Outbox dispatcher invoked', {
    correlation_id: correlationId,
    record_count: event.Records?.length ?? 0,
  });

  return Promise.resolve({ batchItemFailures: [] });
}
