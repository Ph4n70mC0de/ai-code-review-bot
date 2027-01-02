import { describe, expect, it, vi } from 'vitest';
import {
  buildProductionReviewPipeline,
  createReviewWorkerHandler,
} from '../../../src/handlers/review-worker.handler.js';
import { loadBaseConfig } from '../../../src/shared/config.js';
import { createLogger } from '../../../src/shared/logger.js';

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

  it('builds the production pipeline when required secret ARNs are provided and rejects missing ARNs', () => {
    const baseConfig = loadBaseConfig({
      APP_ENV: 'development',
      AWS_REGION: 'us-east-1',
      OPENAI_MODEL: 'gpt-4.1-mini',
    });
    const logger = createLogger({ level: 'error', sink: () => undefined });

    expect(() =>
      buildProductionReviewPipeline({
        baseConfig,
        logger,
        env: {},
      }),
    ).toThrow(/GITHUB_APP_PRIVATE_KEY_SECRET_ARN/);

    const pipeline = buildProductionReviewPipeline({
      baseConfig,
      logger,
      env: {
        GITHUB_APP_PRIVATE_KEY_SECRET_ARN: 'arn:aws:secretsmanager:us-east-1:123:secret:gh',
        OPENAI_API_KEY_SECRET_ARN: 'arn:aws:secretsmanager:us-east-1:123:secret:oai',
      },
    });

    expect(typeof pipeline.checkPrFreshness).toBe('function');
    expect(typeof pipeline.fetchContext).toBe('function');
    expect(typeof pipeline.analyze).toBe('function');
    expect(typeof pipeline.validate).toBe('function');
    expect(typeof pipeline.publish).toBe('function');
    expect(typeof pipeline.publishInProgressCheckRun).toBe('function');
  });
});
