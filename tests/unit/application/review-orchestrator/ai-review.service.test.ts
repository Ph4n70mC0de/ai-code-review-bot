import { describe, expect, it, vi } from 'vitest';
import { AiReviewService } from '../../../../src/application/review-orchestrator/ai-review.service.js';
import type { ReviewProvider } from '../../../../src/application/review-orchestrator/review-provider.port.js';
import type { StaticAnalyzer } from '../../../../src/application/review-orchestrator/scanner.port.js';
import type { CandidateFinding } from '../../../../src/domain/finding/types.js';
import type {
  PreparedPullRequestContext,
  PreparedReviewFile,
} from '../../../../src/domain/review/context.types.js';
import { parseUnifiedDiffPatch } from '../../../../src/domain/review/diff-parser.js';
import { AppError, isAppError } from '../../../../src/shared/errors.js';
import { createLogger } from '../../../../src/shared/logger.js';

function makePreparedFile(filePath: string, addedLine: string): PreparedReviewFile {
  const patch = `@@ -0,0 +1,1 @@\n+${addedLine}`;
  return {
    path: filePath,
    status: 'added',
    language: 'typescript',
    additions: 1,
    deletions: 0,
    patch,
    parsedDiff: parseUnifiedDiffPatch(patch),
    surroundingContext: null,
    priorityScore: 80,
    estimatedTokens: 30,
  };
}

function makeFinding(overrides: Partial<CandidateFinding> = {}): CandidateFinding {
  return {
    schema_version: '1.0',
    finding_id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    rule_id: 'builtin.ts.dynamic-code-eval',
    category: 'security',
    severity: 'high',
    confidence: 0.92,
    title: 'Dynamic code execution',
    path: 'src/index.ts',
    line_start: 1,
    line_end: 1,
    side: 'RIGHT',
    evidence: 'eval(input)',
    problem: 'Untrusted input passed to eval().',
    impact: 'Remote code execution.',
    recommendation: 'Remove eval().',
    code_example: null,
    cwe_id: 'CWE-95',
    owasp_reference: 'A03:2021',
    resource_ids: ['code-injection-prevention'],
    source: ['static-analysis'],
    requires_human_confirmation: true,
    ...overrides,
  };
}

function makeContext(
  files: PreparedReviewFile[],
  partialReasons: string[] = [],
): PreparedPullRequestContext {
  return {
    ref: { installationId: 10, owner: 'acme', repo: 'app', pullNumber: 5 },
    snapshot: {
      number: 5,
      title: 'Update handler',
      body: 'Safe change',
      state: 'open',
      draft: false,
      baseRef: 'main',
      baseSha: '1111111111111111111111111111111111111111',
      headRef: 'feat/x',
      headSha: '2222222222222222222222222222222222222222',
      authorLogin: 'dev',
    },
    files,
    skippedFiles: [],
    totalChangedLines: files.length,
    totalEstimatedTokens: files.reduce((sum, f) => sum + f.estimatedTokens, 0),
    isPartial: partialReasons.length > 0,
    partialReasons,
  };
}

describe('AiReviewService', () => {
  it('orchestrates static analyzer and AI provider and emits redacted usage telemetry', async () => {
    const logLines: string[] = [];
    const logger = createLogger({
      level: 'info',
      sink: (line) => {
        logLines.push(line);
      },
    });

    const staticFinding = makeFinding();
    const aiFinding = makeFinding({
      finding_id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
      rule_id: 'CWE-79',
      title: 'XSS risk',
      cwe_id: 'CWE-79',
      source: ['ai'],
    });

    const staticAnalyzer: StaticAnalyzer = {
      scan: vi.fn().mockResolvedValue({
        status: 'completed',
        findings: [staticFinding],
        reports: [{ engine: 'builtin', status: 'completed', durationMs: 5, findingsCount: 1 }],
      }),
    };

    const reviewProvider: ReviewProvider = {
      providerName: 'openai',
      analyze: vi.fn().mockResolvedValue({
        summary: 'Found one AI issue.',
        abstained: false,
        abstentionReason: null,
        findings: [aiFinding],
        usage: {
          provider: 'openai',
          model: 'gpt-4.1-mini',
          promptVersion: '1.0.0',
          inputTokens: 400,
          outputTokens: 120,
          totalTokens: 520,
          estimatedCostUsd: 0.000352,
          durationMs: 210,
          repairAttempts: 0,
        },
      }),
    };

    const service = new AiReviewService({ staticAnalyzer, reviewProvider, logger });
    const result = await service.execute({
      reviewId: 'rev-1',
      correlationId: 'corr-1',
      context: makeContext([makePreparedFile('src/index.ts', 'const y = eval(input);')]),
    });

    expect(result.status).toBe('completed');
    expect(result.aiStatus).toBe('completed');
    expect(result.staticFindings).toHaveLength(1);
    expect(result.aiFindings).toHaveLength(1);
    expect(result.candidateFindings).toHaveLength(2);
    expect(result.partialReasons).toEqual([]);
    expect(result.usage?.estimatedCostUsd).toBeCloseTo(0.000352, 8);
    expect(logLines.join('\n')).toContain('"estimated_cost_usd":0.000352');
    expect(logLines.join('\n')).not.toContain('eval(input)');
  });

  it('skips AI provider call cleanly when context has no eligible files', async () => {
    const staticAnalyzer: StaticAnalyzer = {
      scan: vi.fn().mockResolvedValue({
        status: 'completed',
        findings: [],
        reports: [{ engine: 'builtin', status: 'completed', durationMs: 1, findingsCount: 0 }],
      }),
    };

    const analyzeMock = vi.fn();
    const service = new AiReviewService({
      staticAnalyzer,
      reviewProvider: { providerName: 'openai', analyze: analyzeMock },
    });

    const result = await service.execute({
      reviewId: 'rev-2',
      correlationId: 'corr-2',
      context: makeContext([], ['no_eligible_files']),
    });

    expect(analyzeMock).not.toHaveBeenCalled();
    expect(result.status).toBe('partial');
    expect(result.aiStatus).toBe('skipped_no_files');
    expect(result.partialReasons).toEqual(['no_eligible_files']);
  });

  it('falls back to partial deterministic review on AI unavailability, invalid output, or prompt budget exceeded', async () => {
    const staticFinding = makeFinding();
    const staticAnalyzer: StaticAnalyzer = {
      scan: vi.fn().mockResolvedValue({
        status: 'completed',
        findings: [staticFinding],
        reports: [{ engine: 'builtin', status: 'completed', durationMs: 3, findingsCount: 1 }],
      }),
    };

    const context = makeContext([makePreparedFile('src/index.ts', 'eval(input);')]);

    const unavailableService = new AiReviewService({
      staticAnalyzer,
      reviewProvider: {
        providerName: 'openai',
        analyze: vi
          .fn()
          .mockRejectedValue(
            new AppError({ code: 'AI_PROVIDER_UNAVAILABLE', message: 'Upstream 503' }),
          ),
      },
    });
    const unavailableResult = await unavailableService.execute({
      reviewId: 'rev-3',
      correlationId: 'corr-3',
      context,
    });
    expect(unavailableResult.status).toBe('partial');
    expect(unavailableResult.aiStatus).toBe('failed');
    expect(unavailableResult.staticFindings).toHaveLength(1);
    expect(unavailableResult.candidateFindings).toHaveLength(1);
    expect(unavailableResult.partialReasons).toContain('ai_provider_unavailable');

    const invalidOutputService = new AiReviewService({
      staticAnalyzer,
      reviewProvider: {
        providerName: 'openai',
        analyze: vi
          .fn()
          .mockRejectedValue(new AppError({ code: 'AI_OUTPUT_INVALID', message: 'Bad JSON' })),
      },
    });
    const invalidResult = await invalidOutputService.execute({
      reviewId: 'rev-4',
      correlationId: 'corr-4',
      context,
    });
    expect(invalidResult.status).toBe('partial');
    expect(invalidResult.aiStatus).toBe('invalid_output');
    expect(invalidResult.partialReasons).toContain('ai_output_invalid');

    const budgetService = new AiReviewService({
      staticAnalyzer,
      reviewProvider: { providerName: 'openai', analyze: vi.fn() },
    });
    const budgetResult = await budgetService.execute({
      reviewId: 'rev-5',
      correlationId: 'corr-5',
      context,
      maxInputTokens: 50,
    });
    expect(budgetResult.status).toBe('partial');
    expect(budgetResult.aiStatus).toBe('skipped_budget');
    expect(budgetResult.partialReasons).toContain('ai_budget_exceeded');
  });

  it('rethrows AI_PROVIDER_RATE_LIMITED so SQS delayed retry handles throttling', async () => {
    const staticAnalyzer: StaticAnalyzer = {
      scan: vi.fn().mockResolvedValue({
        status: 'completed',
        findings: [],
        reports: [],
      }),
    };

    const service = new AiReviewService({
      staticAnalyzer,
      reviewProvider: {
        providerName: 'openai',
        analyze: vi.fn().mockRejectedValue(
          new AppError({
            code: 'AI_PROVIDER_RATE_LIMITED',
            retryAfterSeconds: 25,
            message: '429 rate limited',
          }),
        ),
      },
    });

    let caught: unknown;
    try {
      await service.execute({
        reviewId: 'rev-6',
        correlationId: 'corr-6',
        context: makeContext([makePreparedFile('src/index.ts', 'const ok = 1;')]),
      });
    } catch (error) {
      caught = error;
    }

    expect(isAppError(caught)).toBe(true);
    if (isAppError(caught)) {
      expect(caught.code).toBe('AI_PROVIDER_RATE_LIMITED');
      expect(caught.retryAfterSeconds).toBe(25);
    }
  });

  it('splits overflow files across multiple chunks and completes when all files fit within maxModelCalls', async () => {
    const staticAnalyzer: StaticAnalyzer = {
      scan: vi.fn().mockResolvedValue({
        status: 'completed',
        findings: [],
        reports: [{ engine: 'builtin', status: 'completed', durationMs: 2, findingsCount: 0 }],
      }),
    };

    const fileA = makePreparedFile('src/a.ts', `const a = "${'x'.repeat(2400)}";`);
    const fileB = makePreparedFile('src/b.ts', `const b = "${'y'.repeat(2400)}";`);
    const findingA = makeFinding({
      finding_id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
      path: 'src/a.ts',
      source: ['ai'],
    });
    const findingB = makeFinding({
      finding_id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
      path: 'src/b.ts',
      source: ['ai'],
    });

    const analyzeMock = vi
      .fn()
      .mockResolvedValueOnce({
        summary: 'Chunk 1 findings.',
        abstained: false,
        abstentionReason: null,
        findings: [findingA],
        usage: {
          provider: 'openai',
          model: 'gpt-4.1-mini',
          promptVersion: '1.0.0',
          inputTokens: 900,
          outputTokens: 100,
          totalTokens: 1000,
          estimatedCostUsd: 0.00052,
          durationMs: 120,
          repairAttempts: 0,
        },
      })
      .mockResolvedValueOnce({
        summary: 'Chunk 2 findings.',
        abstained: false,
        abstentionReason: null,
        findings: [findingB],
        usage: {
          provider: 'openai',
          model: 'gpt-4.1-mini',
          promptVersion: '1.0.0',
          inputTokens: 850,
          outputTokens: 90,
          totalTokens: 940,
          estimatedCostUsd: 0.000484,
          durationMs: 110,
          repairAttempts: 1,
        },
      });

    const recordCost = vi.fn();
    const isBudgetExceeded = vi.fn().mockResolvedValue(false);
    const service = new AiReviewService({
      staticAnalyzer,
      reviewProvider: { providerName: 'openai', analyze: analyzeMock },
      defaultMaxModelCalls: 3,
      budgetTracker: {
        recordCost,
        getRollingSpendUsd: vi.fn().mockResolvedValue(0),
        isBudgetExceeded,
      },
    });

    const result = await service.execute({
      reviewId: 'rev-chunk-1',
      correlationId: 'corr-chunk-1',
      context: makeContext([fileA, fileB]),
      maxInputTokens: 1450,
    });

    expect(analyzeMock).toHaveBeenCalledTimes(2);
    expect(result.status).toBe('completed');
    expect(result.aiStatus).toBe('completed');
    expect(result.truncatedFilePaths).toEqual([]);
    expect(result.partialReasons).not.toContain('prompt_context_truncated');
    expect(result.aiFindings).toHaveLength(2);
    expect(result.usage?.modelCalls).toBe(2);
    expect(result.usage?.inputTokens).toBe(1750);
    expect(result.usage?.outputTokens).toBe(190);
    expect(result.usage?.totalTokens).toBe(1940);
    expect(result.usage?.repairAttempts).toBe(1);
    expect(isBudgetExceeded).toHaveBeenCalledWith(undefined, 10);
    expect(recordCost).toHaveBeenCalledWith(0.00052, undefined, 10);
    expect(recordCost).toHaveBeenCalledWith(0.000484, undefined, 10);
  });

  it('stops chunking at maxModelCalls and reports remaining unanalyzed files as partial', async () => {
    const staticAnalyzer: StaticAnalyzer = {
      scan: vi.fn().mockResolvedValue({
        status: 'completed',
        findings: [],
        reports: [{ engine: 'builtin', status: 'completed', durationMs: 2, findingsCount: 0 }],
      }),
    };

    const fileA = makePreparedFile('src/a.ts', `const a = "${'x'.repeat(2400)}";`);
    const fileB = makePreparedFile('src/b.ts', `const b = "${'y'.repeat(2400)}";`);
    const fileC = makePreparedFile('src/c.ts', `const c = "${'z'.repeat(2400)}";`);

    const analyzeMock = vi
      .fn()
      .mockResolvedValueOnce({
        summary: 'Chunk 1.',
        abstained: false,
        abstentionReason: null,
        findings: [],
        usage: {
          provider: 'openai',
          model: 'gpt-4.1-mini',
          promptVersion: '1.0.0',
          inputTokens: 900,
          outputTokens: 50,
          totalTokens: 950,
          estimatedCostUsd: 0.00044,
          durationMs: 100,
          repairAttempts: 0,
        },
      })
      .mockResolvedValueOnce({
        summary: 'Chunk 2.',
        abstained: false,
        abstentionReason: null,
        findings: [],
        usage: {
          provider: 'openai',
          model: 'gpt-4.1-mini',
          promptVersion: '1.0.0',
          inputTokens: 900,
          outputTokens: 50,
          totalTokens: 950,
          estimatedCostUsd: 0.00044,
          durationMs: 100,
          repairAttempts: 0,
        },
      });

    const service = new AiReviewService({
      staticAnalyzer,
      reviewProvider: { providerName: 'openai', analyze: analyzeMock },
      defaultMaxModelCalls: 2,
    });

    const result = await service.execute({
      reviewId: 'rev-chunk-2',
      correlationId: 'corr-chunk-2',
      context: makeContext([fileA, fileB, fileC]),
      maxInputTokens: 1450,
    });

    expect(analyzeMock).toHaveBeenCalledTimes(2);
    expect(result.status).toBe('partial');
    expect(result.partialReasons).toContain('prompt_context_truncated');
    expect(result.truncatedFilePaths).toEqual(['src/c.ts']);
    expect(result.usage?.modelCalls).toBe(2);
  });
});
