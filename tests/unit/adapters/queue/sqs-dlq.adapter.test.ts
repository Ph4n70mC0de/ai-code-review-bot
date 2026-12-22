import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  SendMessageCommand,
} from '@aws-sdk/client-sqs';
import { describe, expect, it, vi } from 'vitest';
import { SqsDlqAdapter } from '../../../../src/adapters/queue/sqs-dlq.adapter.js';
import type { ReviewQueueMessage } from '../../../../src/application/webhook/ports.js';

describe('SqsDlqAdapter', () => {
  it('receives DLQ messages in bounded chunks, maps attributes, and sends/deletes/releases cleanly', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        Messages: [
          {
            MessageId: 'm-1',
            ReceiptHandle: 'rh-1',
            Body: '{"a":1}',
            Attributes: { ApproximateReceiveCount: '4', SentTimestamp: '1700000000000' },
          },
        ],
      })
      .mockResolvedValueOnce({ Messages: [] })
      .mockResolvedValue({});

    const adapter = new SqsDlqAdapter({
      dlqUrl: 'https://sqs.us-east-1.amazonaws.com/123/dlq',
      mainQueueUrl: 'https://sqs.us-east-1.amazonaws.com/123/main',
      waitTimeSeconds: 0,
      sqsClient: { send },
    });

    const received = await adapter.receiveBatch(5);
    expect(received).toEqual([
      {
        messageId: 'm-1',
        receiptHandle: 'rh-1',
        body: '{"a":1}',
        approximateReceiveCount: 4,
        sentTimestamp: '1700000000000',
      },
    ]);
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(ReceiveMessageCommand);

    const queueMsg: ReviewQueueMessage = {
      reviewId: 'review#1#2#3#sha#1.0.0',
      outboxId: 'outbox#review#1#2#3#sha#1.0.0',
      deliveryId: 'del-1',
      correlationId: 'corr-1',
      installationId: 1,
      repositoryId: 2,
      repositoryFullName: 'acme/widget',
      pullNumber: 3,
      headSha: 'sha',
      baseSha: 'base',
      reviewProfileVersion: '1.0.0',
      enqueuedAt: '2026-12-16T00:00:00.000Z',
    };

    await adapter.sendToMainQueue(queueMsg);
    expect(send.mock.calls[2]?.[0]).toBeInstanceOf(SendMessageCommand);

    await adapter.deleteFromDlq('rh-1');
    expect(send.mock.calls[3]?.[0]).toBeInstanceOf(DeleteMessageCommand);

    await adapter.releaseVisibility('rh-1');
    expect(send.mock.calls[4]?.[0]).toBeInstanceOf(ChangeMessageVisibilityCommand);
  });
});
