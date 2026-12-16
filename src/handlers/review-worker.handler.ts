import { createCorrelationId, createLogger } from '../shared/logger.js';

export interface SqsEvent {
  Records?: Array<{ messageId?: string | undefined }>;
}

export interface SqsBatchResponse {
  batchItemFailures: Array<{ itemIdentifier: string }>;
}

const logger = createLogger({ baseContext: { component: 'review-worker' } });

/**
 * Milestone B entrypoint for SQS review worker execution.
 */
export async function handler(event: SqsEvent): Promise<SqsBatchResponse> {
  const correlationId = createCorrelationId();
  logger.info('Review worker invoked', {
    correlation_id: correlationId,
    record_count: event.Records?.length ?? 0,
  });

  return Promise.resolve({ batchItemFailures: [] });
}
