import type { Logger } from '../../shared/logger.js';
import type { OutboxRepository, ReviewQueuePublisher } from './ports.js';

export interface OutboxReconcilerServiceDeps {
  readonly outboxRepository: OutboxRepository;
  readonly publisher: ReviewQueuePublisher;
  readonly logger: Logger;
  readonly staleAfterMs?: number | undefined;
  readonly batchLimit?: number | undefined;
}

export interface ReconcileSummary {
  readonly scanned: number;
  readonly dispatched: number;
  readonly failed: number;
}

const DEFAULT_STALE_AFTER_MS = 60_000;
const DEFAULT_BATCH_LIMIT = 50;

/**
 * Re-dispatches pending outbox items whose stream dispatch did not complete within the recovery window.
 */
export class OutboxReconcilerService {
  private readonly outboxRepository: OutboxRepository;
  private readonly publisher: ReviewQueuePublisher;
  private readonly logger: Logger;
  private readonly staleAfterMs: number;
  private readonly batchLimit: number;

  constructor(deps: OutboxReconcilerServiceDeps) {
    this.outboxRepository = deps.outboxRepository;
    this.publisher = deps.publisher;
    this.logger = deps.logger;
    this.staleAfterMs = deps.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
    this.batchLimit = deps.batchLimit ?? DEFAULT_BATCH_LIMIT;
  }

  async reconcile(now: Date = new Date()): Promise<ReconcileSummary> {
    const cutoffIso = new Date(now.getTime() - this.staleAfterMs).toISOString();
    const pendingItems = await this.outboxRepository.listPendingOutboxItems(
      cutoffIso,
      this.batchLimit,
    );

    let dispatched = 0;
    let failed = 0;

    for (const item of pendingItems) {
      try {
        await this.publisher.publish(item.message);
        await this.outboxRepository.markDispatched(item.outboxId, now.toISOString());
        dispatched += 1;

        this.logger.info('Reconciled pending outbox item', {
          correlation_id: item.message.correlationId,
          review_id: item.message.reviewId,
          outbox_id: item.outboxId,
        });
      } catch (error) {
        failed += 1;
        this.logger.error('Failed to reconcile pending outbox item', {
          correlation_id: item.message.correlationId,
          review_id: item.message.reviewId,
          outbox_id: item.outboxId,
          error,
        });
        await this.outboxRepository.incrementAttempt(item.outboxId, now.toISOString());
      }
    }

    return {
      scanned: pendingItems.length,
      dispatched,
      failed,
    };
  }
}
