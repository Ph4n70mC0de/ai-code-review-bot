import { describe, expect, it } from 'vitest';
import { createMetricsEmitter } from '../../../src/shared/metrics.js';

describe('CloudWatch EMF metrics emitter', () => {
  it('emits valid _aws.CloudWatchMetrics JSON lines with Environment dimension', () => {
    const lines: string[] = [];
    const emitter = createMetricsEmitter({
      environment: 'staging',
      now: () => 1_700_000_000_000,
      sink: (line) => {
        lines.push(line);
      },
    });

    emitter.increment('WebhookSignatureFailure');
    emitter.emit(
      [
        { name: 'ReviewDurationMs', value: 1234, unit: 'Milliseconds' },
        { name: 'AiEstimatedCostUsd', value: 0.0042, unit: 'None' },
      ],
      { outcome: 'COMPLETED' },
    );

    expect(lines).toHaveLength(2);
    const first = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(first['Environment']).toBe('staging');
    expect(first['WebhookSignatureFailure']).toBe(1);
    expect(first['_aws']).toEqual({
      Timestamp: 1_700_000_000_000,
      CloudWatchMetrics: [
        {
          Namespace: 'AiCodeReviewBot',
          Dimensions: [['Environment']],
          Metrics: [{ Name: 'WebhookSignatureFailure', Unit: 'Count' }],
        },
      ],
    });

    const second = JSON.parse(lines[1] ?? '{}') as Record<string, unknown>;
    expect(second['outcome']).toBe('COMPLETED');
    expect(second['ReviewDurationMs']).toBe(1234);
    expect(second['AiEstimatedCostUsd']).toBe(0.0042);
  });
});
