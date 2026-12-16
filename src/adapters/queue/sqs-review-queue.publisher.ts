import { SendMessageCommand } from '@aws-sdk/client-sqs';
import type { ReviewQueueMessage, ReviewQueuePublisher } from '../../application/webhook/ports.js';

export interface SqsClientLike {
  send(command: SendMessageCommand): Promise<unknown>;
}

export interface SqsReviewQueuePublisherOptions {
  readonly sqsClient: SqsClientLike;
  readonly queueUrl: string;
}

/**
 * Publishes review-job messages to Amazon SQS Standard Queue.
 */
export class SqsReviewQueuePublisher implements ReviewQueuePublisher {
  private readonly sqsClient: SqsClientLike;
  private readonly queueUrl: string;

  constructor(options: SqsReviewQueuePublisherOptions) {
    this.sqsClient = options.sqsClient;
    this.queueUrl = options.queueUrl;
  }

  async publish(message: ReviewQueueMessage): Promise<void> {
    await this.sqsClient.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: JSON.stringify(message),
        MessageAttributes: {
          correlationId: {
            DataType: 'String',
            StringValue: message.correlationId,
          },
          reviewId: {
            DataType: 'String',
            StringValue: message.reviewId,
          },
        },
      }),
    );
  }
}
