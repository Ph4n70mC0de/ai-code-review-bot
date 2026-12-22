import { BatchGetCommand, GetCommand, PutCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { describe, expect, it, vi } from 'vitest';
import { DynamoDbOperationalStore } from '../../../../src/adapters/persistence/dynamodb-operational-store.js';

describe('DynamoDbOperationalStore', () => {
  const tableName = 'ReviewJobsTable';

  it('loads and validates per-repository configuration and ignores invalid shapes', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        Item: {
          config: {
            enabled: true,
            reviewProfile: 'security_only',
            excludedPathPrefixes: ['docs/'],
            maxInlineComments: 5,
          },
        },
      })
      .mockResolvedValueOnce({
        Item: {
          config: {
            reviewProfile: 'invalid_profile',
          },
        },
      })
      .mockResolvedValueOnce({});

    const store = new DynamoDbOperationalStore({
      docClient: { send },
      tableName,
      maxReviewsPerInstallationPerHour: 2,
      maxWeeklyBudgetUsd: 1,
    });

    const valid = await store.getRepositoryConfig(10, 20);
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(GetCommand);
    expect(valid).toEqual({
      enabled: true,
      reviewProfile: 'security_only',
      excludedPathPrefixes: ['docs/'],
      maxInlineComments: 5,
    });

    expect(await store.getRepositoryConfig(10, 21)).toBeNull();
    expect(await store.getRepositoryConfig(10, 22)).toBeNull();
  });

  it('enforces atomic hourly per-installation fairness limits', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ Attributes: { count: 1 } })
      .mockRejectedValueOnce(
        Object.assign(new Error('condition failed'), { name: 'ConditionalCheckFailedException' }),
      );

    const store = new DynamoDbOperationalStore({
      docClient: { send },
      tableName,
      maxReviewsPerInstallationPerHour: 2,
      maxWeeklyBudgetUsd: 10,
    });

    const nowMs = Date.parse('2026-12-22T12:15:00.000Z');
    const first = await store.checkAndRecord(101, nowMs);
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(UpdateCommand);
    expect(first).toEqual({ allowed: true, remaining: 1 });

    const throttled = await store.checkAndRecord(101, nowMs);
    expect(throttled.allowed).toBe(false);
    if (!throttled.allowed) {
      expect(throttled.retryAfterSeconds).toBeGreaterThanOrEqual(45 * 60);
      expect(throttled.retryAfterSeconds).toBeLessThanOrEqual(60 * 60);
    }
  });

  it('records daily spend buckets, sums rolling 7-day spend, and flags budget exceeded', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        Responses: {
          [tableName]: [{ spendMicroUsd: 600_000 }, { spendMicroUsd: 500_000 }],
        },
      })
      .mockResolvedValueOnce({
        Responses: {
          [tableName]: [{ spendMicroUsd: 600_000 }, { spendMicroUsd: 500_000 }],
        },
      });

    const store = new DynamoDbOperationalStore({
      docClient: { send },
      tableName,
      maxReviewsPerInstallationPerHour: 30,
      maxWeeklyBudgetUsd: 1,
    });

    const nowMs = Date.parse('2026-12-22T12:00:00.000Z');
    await store.recordCost(0.25, nowMs);
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(UpdateCommand);

    const spend = await store.getRollingSpendUsd(nowMs);
    expect(send.mock.calls[1]?.[0]).toBeInstanceOf(BatchGetCommand);
    expect(spend).toBe(1.1);
    expect(await store.isBudgetExceeded(nowMs)).toBe(true);
  });

  it('persists ReviewUsage records with bounded TTL and GSI2 installation scoping', async () => {
    const send = vi.fn().mockResolvedValue({});
    const store = new DynamoDbOperationalStore({
      docClient: { send },
      tableName,
      maxReviewsPerInstallationPerHour: 30,
      maxWeeklyBudgetUsd: 150,
    });

    await store.recordReviewUsage({
      reviewId: 'review#10#20#1#sha#1.0.0',
      installationId: 10,
      repositoryId: 20,
      recordedAt: '2026-12-22T12:00:00.000Z',
      usage: {
        provider: 'openai',
        model: 'gpt-4.1-mini',
        promptVersion: '1.0.0',
        inputTokens: 1000,
        outputTokens: 200,
        totalTokens: 1200,
        estimatedCostUsd: 0.00072,
        durationMs: 450,
        repairAttempts: 0,
      },
    });

    const cmd = send.mock.calls[0]?.[0] as PutCommand;
    expect(cmd).toBeInstanceOf(PutCommand);
    expect(cmd.input.Item).toMatchObject({
      pk: 'review#10#20#1#sha#1.0.0',
      sk: 'USAGE',
      entityType: 'REVIEW_USAGE',
      gsi2pk: 'install-items#10',
      totalTokens: 1200,
    });
    expect(typeof cmd.input.Item?.['ttl']).toBe('number');
  });

  it('retries UnprocessedKeys when summing rolling spend and tracks unique PRs per week', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({
        Responses: { [tableName]: [{ spendMicroUsd: 400_000 }] },
        UnprocessedKeys: {
          [tableName]: { Keys: [{ pk: 'budget#global', sk: 'DAY#2026-12-21' }] },
        },
      })
      .mockResolvedValueOnce({
        Responses: { [tableName]: [{ spendMicroUsd: 300_000 }] },
      })
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(
        Object.assign(new Error('exists'), { name: 'ConditionalCheckFailedException' }),
      );

    const store = new DynamoDbOperationalStore({
      docClient: { send },
      tableName,
      maxReviewsPerInstallationPerHour: 30,
      maxWeeklyBudgetUsd: 150,
    });

    const nowMs = Date.parse('2026-12-22T12:00:00.000Z');
    expect(await store.getRollingSpendUsd(nowMs)).toBe(0.7);
    expect(
      await store.recordUniquePrReviewedIfAbsent({
        installationId: 10,
        repositoryId: 20,
        pullNumber: 5,
        recordedAtMs: nowMs,
      }),
    ).toBe(true);
    expect(
      await store.recordUniquePrReviewedIfAbsent({
        installationId: 10,
        repositoryId: 20,
        pullNumber: 5,
        recordedAtMs: nowMs,
      }),
    ).toBe(false);
  });
});
