import type { Logger } from '../../shared/logger.js';
import type { MetricsEmitter } from '../../shared/metrics.js';
import type { OutboxRepository, ReviewQueuePublisher } from './ports.js';

export interface OutboxReconcilerServiceDeps {
  readonly outboxRepository: OutboxRepository;
  readonly publisher: ReviewQueuePublisher;
  readonly logger: Logger;
  readonly metrics?: MetricsEmitter | undefined;
  readonly staleAfterMs?: number | undefined;
  readonly batchLimit?: number | undefined;
  readonly maxReconcileAttempts?: number | undefined;
}

export interface ReconcileSummary {
  readonly scanned: number;
  readonly dispatched: number;
  readonly failed: number;
  readonly deadLettered?: number | undefined;
}

const DEFAULT_STALE_AFTER_MS = 60_000;
const DEFAULT_BATCH_LIMIT = 50;
const DEFAULT_MAX_RECONCILE_ATTEMPTS = 5;

/**
 * Re-dispatches pending outbox items whose stream dispatch did not complete within the recovery window,
 * dead-lettering poison items after bounded attempts to prevent head-of-line starvation.
 */
export class OutboxReconcilerService {
  private readonly outboxRepository: OutboxRepository;
  private readonly publisher: ReviewQueuePublisher;
  private readonly logger: Logger;
  private readonly metrics: MetricsEmitter | undefined;
  private readonly staleAfterMs: number;
  private readonly batchLimit: number;
  private readonly maxReconcileAttempts: number;

  constructor(deps: OutboxReconcilerServiceDeps) {
    this.outboxRepository = deps.outboxRepository;
    this.publisher = deps.publisher;
    this.logger = deps.logger;
    this.metrics = deps.metrics;
    this.staleAfterMs = deps.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
    this.batchLimit = deps.batchLimit ?? DEFAULT_BATCH_LIMIT;
    this.maxReconcileAttempts = deps.maxReconcileAttempts ?? DEFAULT_MAX_RECONCILE_ATTEMPTS;
  }

  async reconcile(now: Date = new Date()): Promise<ReconcileSummary> {
    const cutoffIso = new Date(now.getTime() - this.staleAfterMs).toISOString();
    let malformedDeadLettered = 0;
    const pendingItems = await this.outboxRepository.listPendingOutboxItems(
      cutoffIso,
      this.batchLimit,
      {
        onMalformedDeadLettered: () => {
          malformedDeadLettered += 1;
          this.metrics?.increment('OutboxDeadLettered', 1, { reason: 'malformed_outbox_payload' });
        },
      },
    );

    if (pendingItems.length > 0) {
      let oldestAgeSeconds = 0;
      for (const item of pendingItems) {
        const createdMs = Date.parse(item.createdAt);
        if (Number.isFinite(createdMs)) {
          oldestAgeSeconds = Math.max(
            oldestAgeSeconds,
            Math.max(0, Math.floor((now.getTime() - createdMs) / 1000)),
          );
        }
      }
      this.metrics?.emit([
        { name: 'OutboxPendingCount', value: pendingItems.length, unit: 'Count' },
        { name: 'OutboxOldestAgeSeconds', value: oldestAgeSeconds, unit: 'Seconds' },
      ]);
    }

    let dispatched = 0;
    let failed = 0;
    let deadLettered = malformedDeadLettered;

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
          attempt_count: item.attemptCount + 1,
          error,
        });

        try {
          if (
            item.attemptCount + 1 >= this.maxReconcileAttempts &&
            this.outboxRepository.markDeadLettered
          ) {
            await this.outboxRepository.markDeadLettered(
              item.outboxId,
              now.toISOString(),
              'max_reconcile_attempts_exceeded',
            );
            deadLettered += 1;
            this.metrics?.increment('OutboxDeadLettered');
          } else {
            await this.outboxRepository.incrementAttempt(item.outboxId, now.toISOString());
          }
        } catch (updateError) {
          this.logger.error('Failed to update outbox attempt metadata', {
            outbox_id: item.outboxId,
            error: updateError,
          });
        }
      }
    }

    return {
      scanned: pendingItems.length,
      dispatched,
      failed,
      ...(deadLettered > 0 ? { deadLettered } : {}),
    };
  }
}
