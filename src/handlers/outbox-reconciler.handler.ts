import { createCorrelationId, createLogger } from '../shared/logger.js';

export interface ReconcilerResult {
  reconciled: number;
}

const logger = createLogger({ baseContext: { component: 'outbox-reconciler' } });

/**
 * Milestone B entrypoint for scheduled outbox reconciliation.
 */
export async function handler(): Promise<ReconcilerResult> {
  const correlationId = createCorrelationId();
  logger.info('Outbox reconciler invoked', { correlation_id: correlationId });

  return Promise.resolve({ reconciled: 0 });
}
