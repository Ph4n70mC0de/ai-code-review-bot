import { describe, expect, it, vi } from 'vitest';
import { createReviewWorkerHandler } from '../../../src/handlers/review-worker.handler.js';

describe('review worker handler', () => {
  it('delegates SQS event records to ReviewWorkerService and returns batchItemFailures', async () => {
    const processBatch = vi.fn().mockResolvedValue({
      batchItemFailures: [{ itemIdentifier: 'msg-2' }],
    });

    const handler = createReviewWorkerHandler({
      workerService: { processBatch },
    });

    const event = {
      Records: [
        { messageId: 'msg-1', body: '{}' },
        { messageId: 'msg-2', body: '{}' },
      ],
    };

    const result = await handler(event);
    expect(processBatch).toHaveBeenCalledWith(event);
    expect(result).toEqual({
      batchItemFailures: [{ itemIdentifier: 'msg-2' }],
    });
  });
});
