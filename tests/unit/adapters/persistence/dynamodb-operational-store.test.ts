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

  it('persists metadata-only ReviewFinding records with GSI2 installation scoping and no source snippets', async () => {
    const send = vi.fn().mockResolvedValue({});
    const store = new DynamoDbOperationalStore({
      docClient: { send },
      tableName,
      maxReviewsPerInstallationPerHour: 30,
      maxWeeklyBudgetUsd: 150,
    });

    await store.recordReviewFindings({
      reviewId: 'review#10#20#1#sha#1.0.0',
      installationId: 10,
      repositoryId: 20,
      recordedAt: '2026-12-22T12:00:00.000Z',
      findings: [
        {
          schema_version: '1.0',
          finding_id: 'finding-123',
          category: 'security',
          severity: 'high',
          confidence: 0.92,
          title: 'SQL injection risk',
          path: 'src/db.ts',
          line_start: 10,
          line_end: 12,
          side: 'RIGHT',
          evidence: 'SECRET_SNIPPET_MUST_NOT_BE_STORED',
          problem: 'Raw interpolation',
          impact: 'Data leak',
          recommendation: 'Parameterize query',
          code_example: 'db.query("SELECT $1", [id])',
          cwe_id: 'CWE-89',
          owasp_reference: 'A03:2021',
          resource_ids: ['sql-injection-prevention'],
          source: ['ai', 'static-analysis'],
          requires_human_confirmation: true,
          inlineEligible: true,
          language: 'typescript',
          resources: [],
          placement: 'inline',
        },
      ],
    });

    const cmd = send.mock.calls[0]?.[0] as PutCommand;
    expect(cmd).toBeInstanceOf(PutCommand);
    expect(cmd.input.Item).toMatchObject({
      pk: 'review#10#20#1#sha#1.0.0',
      sk: 'FINDING#finding-123',
      entityType: 'REVIEW_FINDING',
      reviewId: 'review#10#20#1#sha#1.0.0',
      installationId: 10,
      repositoryId: 20,
      findingId: 'finding-123',
      path: 'src/db.ts',
      lineStart: 10,
      lineEnd: 12,
      side: 'RIGHT',
      severity: 'high',
      confidence: 0.92,
      category: 'security',
      cweId: 'CWE-89',
      placement: 'inline',
      source: ['ai', 'static-analysis'],
      gsi2pk: 'install-items#10',
      gsi2sk: 'FINDING#review#10#20#1#sha#1.0.0#finding-123',
    });
    expect(cmd.input.Item?.['evidence']).toBeUndefined();
    expect(cmd.input.Item?.['code_example']).toBeUndefined();
    expect(typeof cmd.input.Item?.['ttl']).toBe('number');
  });

  it('persists modelCalls on ReviewUsage and enforces per-installation weekly USD budget via BatchGet', async () => {
    const send = vi
      .fn()
      // recordReviewUsage PutCommand
      .mockResolvedValueOnce({})
      // recordCost(0.3, nowMs, 42) -> global + installation UpdateCommands
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      // getRollingSpendUsd(nowMs, 42)
      .mockResolvedValueOnce({
        Responses: { [tableName]: [{ spendMicroUsd: 2_600_000 }] },
      })
      // isBudgetExceeded(nowMs, 42) -> global check (under 150) + installation check (over 2.5)
      .mockResolvedValueOnce({
        Responses: { [tableName]: [{ spendMicroUsd: 5_000_000 }] },
      })
      .mockResolvedValueOnce({
        Responses: { [tableName]: [{ spendMicroUsd: 2_600_000 }] },
      });

    const store = new DynamoDbOperationalStore({
      docClient: { send },
      tableName,
      maxReviewsPerInstallationPerHour: 30,
      maxWeeklyBudgetUsd: 150,
      maxInstallationWeeklyBudgetUsd: 2.5,
    });

    await store.recordReviewUsage({
      reviewId: 'review#42#99#1#sha#1.0.0',
      installationId: 42,
      repositoryId: 99,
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
        modelCalls: 2,
      },
    });
    const usageCmd = send.mock.calls[0]?.[0] as PutCommand;
    expect(usageCmd.input.Item?.['modelCalls']).toBe(2);

    const nowMs = Date.parse('2026-12-22T12:00:00.000Z');
    await store.recordCost(0.3, nowMs, 42);
    const installBudgetCmd = send.mock.calls[2]?.[0] as UpdateCommand;
    expect(installBudgetCmd).toBeInstanceOf(UpdateCommand);
    expect(installBudgetCmd.input.Key).toEqual({
      pk: 'budget#installation#42',
      sk: 'DAY#2026-12-22',
    });

    expect(await store.getRollingSpendUsd(nowMs, 42)).toBe(2.6);
    expect(send.mock.calls[3]?.[0]).toBeInstanceOf(BatchGetCommand);
    expect(await store.isBudgetExceeded(nowMs, 42)).toBe(true);
  });

  it('records maintainer feedback labels conditionally on persisted ReviewFinding records', async () => {
    const send = vi.fn().mockResolvedValue({});
    const store = new DynamoDbOperationalStore({
      docClient: { send },
      tableName,
      maxReviewsPerInstallationPerHour: 30,
      maxWeeklyBudgetUsd: 150,
    });

    await store.recordFindingFeedback({
      reviewId: 'review#10#20#1#sha#1.0.0',
      findingId: 'finding-123',
      label: 'false_positive',
      recordedBy: 'maintainer-1',
      recordedAt: '2027-01-02T00:00:00.000Z',
      note: 'Validated by middleware',
    });

    const cmd = send.mock.calls[0]?.[0] as UpdateCommand;
    expect(cmd).toBeInstanceOf(UpdateCommand);
    expect(cmd.input.Key).toEqual({
      pk: 'review#10#20#1#sha#1.0.0',
      sk: 'FINDING#finding-123',
    });
    expect(cmd.input.ConditionExpression).toBe('attribute_exists(pk)');
    expect(cmd.input.ExpressionAttributeValues).toMatchObject({
      ':label': 'false_positive',
      ':recordedBy': 'maintainer-1',
      ':recordedAt': '2027-01-02T00:00:00.000Z',
      ':note': 'Validated by middleware',
    });
  });
});
