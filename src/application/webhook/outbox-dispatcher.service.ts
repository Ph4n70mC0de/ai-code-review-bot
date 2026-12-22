import { ReviewQueueMessageSchema } from '../../schemas/webhook.schema.js';
import type { Logger } from '../../shared/logger.js';
import type { OutboxRepository, ReviewQueueMessage, ReviewQueuePublisher } from './ports.js';

export interface DynamoDbAttributeValue {
  S?: string | undefined;
  N?: string | undefined;
}

export interface DynamoDbStreamRecord {
  eventID?: string | undefined;
  eventName?: string | undefined;
  dynamodb?: {
    SequenceNumber?: string | undefined;
    OldImage?: Record<string, DynamoDbAttributeValue> | undefined;
    NewImage?: Record<string, DynamoDbAttributeValue> | undefined;
  };
}

export interface DynamoDbStreamBatchEvent {
  Records?: DynamoDbStreamRecord[] | undefined;
}

export interface BatchItemFailure {
  itemIdentifier: string;
}

export interface BatchResponse {
  batchItemFailures: BatchItemFailure[];
}

export interface OutboxDispatcherServiceDeps {
  readonly publisher: ReviewQueuePublisher;
  readonly outboxRepository: OutboxRepository;
  readonly logger: Logger;
  readonly now?: (() => Date) | undefined;
}

function readStringAttr(
  image: Record<string, DynamoDbAttributeValue>,
  key: string,
): string | undefined {
  return image[key]?.S;
}

function readNumberAttr(
  image: Record<string, DynamoDbAttributeValue>,
  key: string,
): number | undefined {
  const raw = image[key]?.N;
  if (raw === undefined) {
    return undefined;
  }
  const num = Number(raw);
  return Number.isFinite(num) ? num : undefined;
}

function parseOutboxStreamImage(
  image: Record<string, DynamoDbAttributeValue>,
): ReviewQueueMessage | null {
  if (readStringAttr(image, 'entityType') !== 'OUTBOX') {
    return null;
  }

  const parsed = ReviewQueueMessageSchema.safeParse({
    reviewId: readStringAttr(image, 'reviewId'),
    outboxId: readStringAttr(image, 'outboxId'),
    deliveryId: readStringAttr(image, 'deliveryId'),
    correlationId: readStringAttr(image, 'correlationId'),
    installationId: readNumberAttr(image, 'installationId'),
    repositoryId: readNumberAttr(image, 'repositoryId'),
    repositoryFullName: readStringAttr(image, 'repositoryFullName'),
    pullNumber: readNumberAttr(image, 'pullNumber'),
    headSha: readStringAttr(image, 'headSha'),
    baseSha: readStringAttr(image, 'baseSha'),
    reviewProfileVersion: readStringAttr(image, 'reviewProfileVersion'),
    checkRunId: readNumberAttr(image, 'checkRunId'),
    publicationVersion: readStringAttr(image, 'publicationVersion'),
    enqueuedAt: readStringAttr(image, 'enqueuedAt'),
  });

  if (!parsed.success) {
    return null;
  }

  return parsed.data;
}

/**
 * Publishes newly inserted OUTBOX records from DynamoDB Streams to SQS with partial batch failure reporting.
 */
export class OutboxDispatcherService {
  private readonly publisher: ReviewQueuePublisher;
  private readonly outboxRepository: OutboxRepository;
  private readonly logger: Logger;
  private readonly now: () => Date;

  constructor(deps: OutboxDispatcherServiceDeps) {
    this.publisher = deps.publisher;
    this.outboxRepository = deps.outboxRepository;
    this.logger = deps.logger;
    this.now = deps.now ?? (() => new Date());
  }

  async dispatchBatch(event: DynamoDbStreamBatchEvent): Promise<BatchResponse> {
    const records = event.Records ?? [];
    const batchItemFailures: BatchItemFailure[] = [];

    for (const record of records) {
      const failureId = record.dynamodb?.SequenceNumber ?? record.eventID ?? '';
      const eventId = record.eventID ?? failureId;
      if (record.eventName !== 'INSERT') {
        continue;
      }

      const newImage = record.dynamodb?.NewImage;
      if (!newImage) {
        continue;
      }

      if (readStringAttr(newImage, 'entityType') !== 'OUTBOX') {
        continue;
      }

      const message = parseOutboxStreamImage(newImage);
      if (!message) {
        this.logger.error('Skipping malformed OUTBOX stream record', { event_id: eventId });
        continue;
      }

      try {
        await this.publisher.publish(message);
        await this.outboxRepository.markDispatched(message.outboxId, this.now().toISOString());

        this.logger.info('Dispatched outbox item to SQS', {
          correlation_id: message.correlationId,
          review_id: message.reviewId,
          outbox_id: message.outboxId,
        });
      } catch (error) {
        this.logger.error('Failed to dispatch outbox item', {
          correlation_id: message.correlationId,
          review_id: message.reviewId,
          outbox_id: message.outboxId,
          error,
        });
        if (failureId.length > 0) {
          batchItemFailures.push({ itemIdentifier: failureId });
        }
      }
    }

    return { batchItemFailures };
  }
}
