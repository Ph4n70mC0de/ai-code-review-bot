import { ChangeMessageVisibilityCommand } from '@aws-sdk/client-sqs';

export interface SqsVisibilityClientLike {
  send(command: object): Promise<unknown>;
}

export interface QueueVisibilityAdapter {
  changeMessageVisibility(receiptHandle: string, visibilityTimeoutSeconds: number): Promise<void>;
}

export interface SqsQueueVisibilityAdapterOptions {
  readonly sqsClient: SqsVisibilityClientLike;
  readonly queueUrl: string;
}

const MIN_VISIBILITY_TIMEOUT_SECONDS = 0;
const MAX_VISIBILITY_TIMEOUT_SECONDS = 43_200; // AWS SQS 12-hour maximum

/**
 * Applies explicit per-message visibility timeouts (Retry-After / exponential backoff)
 * on SQS ReviewQueue messages without blocking the entire worker Lambda.
 */
export class SqsQueueVisibilityAdapter implements QueueVisibilityAdapter {
  private readonly sqsClient: SqsVisibilityClientLike;
  private readonly queueUrl: string;

  constructor(options: SqsQueueVisibilityAdapterOptions) {
    this.sqsClient = options.sqsClient;
    this.queueUrl = options.queueUrl;
  }

  async changeMessageVisibility(
    receiptHandle: string,
    visibilityTimeoutSeconds: number,
  ): Promise<void> {
    if (!receiptHandle || receiptHandle.trim().length === 0) {
      return;
    }

    const clampedSeconds = Math.min(
      MAX_VISIBILITY_TIMEOUT_SECONDS,
      Math.max(MIN_VISIBILITY_TIMEOUT_SECONDS, Math.ceil(visibilityTimeoutSeconds)),
    );

    await this.sqsClient.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: this.queueUrl,
        ReceiptHandle: receiptHandle,
        VisibilityTimeout: clampedSeconds,
      }),
    );
  }
}
