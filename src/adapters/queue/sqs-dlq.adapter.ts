import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
  SQSClient,
} from '@aws-sdk/client-sqs';
import type { DlqMessage, DlqQueueAdapter } from '../../application/operations/ports.js';
import type { ReviewQueueMessage } from '../../application/webhook/ports.js';

export interface SqsDlqAdapterOptions {
  readonly dlqUrl: string;
  readonly mainQueueUrl: string;
  readonly waitTimeSeconds?: number | undefined;
  readonly sqsClient?: Pick<SQSClient, 'send'> | undefined;
}

/**
 * AWS SQS implementation for bounded DLQ inspection, replay to main queue, and visibility release.
 */
export class SqsDlqAdapter implements DlqQueueAdapter {
  private readonly dlqUrl: string;
  private readonly mainQueueUrl: string;
  private readonly waitTimeSeconds: number;
  private readonly sqsClient: Pick<SQSClient, 'send'>;

  constructor(options: SqsDlqAdapterOptions) {
    this.dlqUrl = options.dlqUrl;
    this.mainQueueUrl = options.mainQueueUrl;
    this.waitTimeSeconds = options.waitTimeSeconds ?? 1;
    this.sqsClient = options.sqsClient ?? new SQSClient({});
  }

  async receiveBatch(maxMessages: number): Promise<DlqMessage[]> {
    const collected: DlqMessage[] = [];
    const seenIds = new Set<string>();

    while (collected.length < maxMessages) {
      const remaining = maxMessages - collected.length;
      const chunkSize = Math.min(10, remaining);
      const response = (await this.sqsClient.send(
        new ReceiveMessageCommand({
          QueueUrl: this.dlqUrl,
          MaxNumberOfMessages: chunkSize,
          WaitTimeSeconds: this.waitTimeSeconds,
          VisibilityTimeout: 300,
          MessageSystemAttributeNames: ['ApproximateReceiveCount', 'SentTimestamp'],
        }),
      )) as {
        Messages?:
          | Array<{
              MessageId?: string | undefined;
              ReceiptHandle?: string | undefined;
              Body?: string | undefined;
              Attributes?: Record<string, string | undefined> | undefined;
            }>
          | undefined;
      };

      const batch = response.Messages ?? [];
      if (batch.length === 0) {
        break;
      }

      let addedNew = false;
      for (const raw of batch) {
        if (!raw.MessageId || !raw.ReceiptHandle || raw.Body === undefined) {
          continue;
        }
        if (seenIds.has(raw.MessageId)) {
          await this.releaseVisibility(raw.ReceiptHandle);
          continue;
        }
        seenIds.add(raw.MessageId);
        addedNew = true;

        const receiveCountRaw = raw.Attributes?.['ApproximateReceiveCount'];
        const receiveCount = receiveCountRaw !== undefined ? Number(receiveCountRaw) : undefined;
        const sentTimestamp = raw.Attributes?.['SentTimestamp'];

        collected.push({
          messageId: raw.MessageId,
          receiptHandle: raw.ReceiptHandle,
          body: raw.Body,
          ...(receiveCount !== undefined && Number.isFinite(receiveCount)
            ? { approximateReceiveCount: receiveCount }
            : {}),
          ...(sentTimestamp !== undefined ? { sentTimestamp } : {}),
        });
      }

      if (!addedNew) {
        break;
      }
    }

    return collected;
  }

  async sendToMainQueue(message: ReviewQueueMessage): Promise<void> {
    await this.sqsClient.send(
      new SendMessageCommand({
        QueueUrl: this.mainQueueUrl,
        MessageBody: JSON.stringify(message),
        MessageAttributes: {
          correlationId: { DataType: 'String', StringValue: message.correlationId },
          reviewId: { DataType: 'String', StringValue: message.reviewId },
          operatorReplay: { DataType: 'String', StringValue: 'true' },
        },
      }),
    );
  }

  async deleteFromDlq(receiptHandle: string): Promise<void> {
    await this.sqsClient.send(
      new DeleteMessageCommand({
        QueueUrl: this.dlqUrl,
        ReceiptHandle: receiptHandle,
      }),
    );
  }

  async releaseVisibility(receiptHandle: string): Promise<void> {
    await this.sqsClient.send(
      new ChangeMessageVisibilityCommand({
        QueueUrl: this.dlqUrl,
        ReceiptHandle: receiptHandle,
        VisibilityTimeout: 0,
      }),
    );
  }
}
