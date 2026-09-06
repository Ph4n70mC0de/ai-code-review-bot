import { SendMessageCommand, SQSClient } from '@aws-sdk/client-sqs';
import type { JobMessage } from '@acrb/schemas';
import type { ReviewJobQueue } from './queue.js';

/** Minimal SQS surface we depend on, so tests can inject a fake. */
export interface SQSSendLike {
  send(command: SendMessageCommand): Promise<unknown>;
}

export function createSqsClient(region: string): SQSSendLike {
  return new SQSClient({ region });
}

/**
 * SQS-backed review queue. Batching (up to 10 messages per send) is not used
 * here: webhook bursts arrive one delivery at a time, and a single
 * SendMessage per accepted event keeps the acknowledgement path simple and
 * independently retryable.
 */
export class SqsJobQueue implements ReviewJobQueue {
  private readonly client: SQSSendLike;
  private readonly queueUrl: string;

  constructor(client: SQSSendLike, queueUrl: string) {
    this.client = client;
    this.queueUrl = queueUrl;
  }

  async send(message: JobMessage): Promise<void> {
    await this.client.send(
      new SendMessageCommand({
        QueueUrl: this.queueUrl,
        MessageBody: JSON.stringify(message),
      }),
    );
  }
}
