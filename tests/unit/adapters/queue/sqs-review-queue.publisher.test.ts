import { SendMessageCommand } from '@aws-sdk/client-sqs';
import { describe, expect, it, vi } from 'vitest';
import { SqsReviewQueuePublisher } from '../../../../src/adapters/queue/sqs-review-queue.publisher.js';

describe('SqsReviewQueuePublisher', () => {
  it('publishes serialized review job messages with correlation and review attributes', async () => {
    const send = vi.fn().mockResolvedValue({ MessageId: 'sqs-msg-1' });
    const publisher = new SqsReviewQueuePublisher({
      sqsClient: { send },
      queueUrl: 'https://sqs.us-east-1.amazonaws.com/123456789012/review-queue',
    });

    await publisher.publish({
      reviewId: 'review#1#2#3#sha#1.0.0',
      outboxId: 'outbox#review#1#2#3#sha#1.0.0',
      deliveryId: 'del-1',
      correlationId: 'corr-1',
      installationId: 1,
      repositoryId: 2,
      repositoryFullName: 'Ph4n70mC0de/demo',
      pullNumber: 3,
      headSha: 'sha',
      baseSha: 'base',
      reviewProfileVersion: '1.0.0',
      enqueuedAt: '2026-12-16T00:00:00.000Z',
    });

    expect(send).toHaveBeenCalledTimes(1);
    const cmd = send.mock.calls[0]?.[0] as SendMessageCommand;
    expect(cmd).toBeInstanceOf(SendMessageCommand);
    expect(cmd.input.QueueUrl).toBe(
      'https://sqs.us-east-1.amazonaws.com/123456789012/review-queue',
    );
    expect(cmd.input.MessageAttributes?.['correlationId']?.StringValue).toBe('corr-1');
    expect(cmd.input.MessageAttributes?.['reviewId']?.StringValue).toBe('review#1#2#3#sha#1.0.0');
  });
});
