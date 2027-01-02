import { describe, expect, it, vi } from 'vitest';
import { CHECK_RUN_NAME } from '../../../../src/application/publication/formatters.js';
import { GitHubReviewPublisher } from '../../../../src/application/publication/github-review.publisher.js';
import type { ExecuteAiReviewResult } from '../../../../src/application/review-orchestrator/ai-review.service.js';
import type { ValidateAndSelectResult } from '../../../../src/application/review-orchestrator/finding-validation.service.js';
import type { GitHubClient } from '../../../../src/application/review-orchestrator/github.port.js';
import type { EnrichedFinding } from '../../../../src/domain/policies/publication-policy.js';
import type { PreparedPullRequestContext } from '../../../../src/domain/review/context.types.js';
import { AppError, isAppError } from '../../../../src/shared/errors.js';
import { createLogger } from '../../../../src/shared/logger.js';

function makeFinding(overrides: Partial<EnrichedFinding> = {}): EnrichedFinding {
  return {
    schema_version: '1.0',
    finding_id: 'a'.repeat(24),
    rule_id: 'builtin.ts.sql-interpolation',
    category: 'security',
    severity: 'high',
    confidence: 0.93,
    title: 'Potential SQL injection',
    path: 'src/db.ts',
    line_start: 12,
    line_end: 12,
    side: 'RIGHT',
    evidence: 'db.query(`SELECT * FROM users WHERE id = ${id}`)',
    problem: 'Interpolates user input.',
    impact: 'Unauthorized query alteration.',
    recommendation: 'Use bound placeholders.',
    code_example: null,
    cwe_id: 'CWE-89',
    owasp_reference: 'A03:2021',
    resource_ids: ['sql-injection-prevention'],
    source: ['static-analysis'],
    requires_human_confirmation: true,
    inlineEligible: true,
    language: 'typescript',
    resources: [],
    placement: 'inline',
    ...overrides,
  };
}

function makeContext(): PreparedPullRequestContext {
  return {
    ref: { installationId: 10, owner: 'acme', repo: 'app', pullNumber: 5 },
    snapshot: {
      number: 5,
      title: 'Add query',
      body: null,
      state: 'open',
      draft: false,
      baseRef: 'main',
      baseSha: '1111111111111111111111111111111111111111',
      headRef: 'feat/q',
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      authorLogin: 'dev',
    },
    files: [],
    skippedFiles: [],
    totalChangedLines: 5,
    totalEstimatedTokens: 50,
    isPartial: false,
    partialReasons: [],
  };
}

function makeAiResult(): ExecuteAiReviewResult {
  return {
    status: 'completed',
    aiStatus: 'completed',
    promptVersion: '1.0.0',
    summary: 'Analyzed diff cleanly.',
    staticResult: { status: 'completed', findings: [], reports: [] },
    staticFindings: [],
    aiFindings: [],
    candidateFindings: [],
    usage: null,
    partialReasons: [],
    truncatedFilePaths: [],
    abstained: false,
    abstentionReason: null,
  };
}

function makeValidationResult(inlineFindings: EnrichedFinding[]): ValidateAndSelectResult {
  return {
    inlineFindings,
    summaryOnlyFindings: [],
    publishedFindings: inlineFindings,
    suppressedFindings: [],
    checkRunConclusion: inlineFindings.length > 0 ? 'neutral' : 'success',
    countsBySeverity: {
      critical: 0,
      high: inlineFindings.length,
      medium: 0,
      low: 0,
      informational: 0,
    },
    countsByCategory: {
      correctness: 0,
      security: inlineFindings.length,
      performance: 0,
      reliability: 0,
      maintainability: 0,
      testing: 0,
      api_design: 0,
    },
    rejectedFindings: [],
    mergedDuplicatesCount: 0,
    catalogueVersion: '1.0.0',
    totalInputCandidates: inlineFindings.length,
  };
}

function makeGitHubClient(overrides: Partial<GitHubClient> = {}): GitHubClient {
  return {
    getPullRequest: vi.fn(),
    getCurrentPullRequestHead: vi.fn(),
    listChangedFiles: vi.fn(),
    getFileContent: vi.fn(),
    createOrUpdateCheckRun: vi.fn().mockResolvedValue({ checkRunId: 7001 }),
    createPullRequestReview: vi.fn().mockResolvedValue({ reviewId: 9001 }),
    ...overrides,
  };
}

describe('GitHubReviewPublisher', () => {
  it('publishes completed Check Run and one consolidated COMMENT review when inline findings exist', async () => {
    const githubClient = makeGitHubClient();
    const publisher = new GitHubReviewPublisher({
      githubClient,
      logger: createLogger({ level: 'error', sink: () => undefined }),
    });

    const result = await publisher.publishReview({
      ref: { installationId: 10, owner: 'acme', repo: 'app', pullNumber: 5 },
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      reviewId: 'rev-1',
      correlationId: 'corr-1',
      reviewProfileVersion: '1.0.0',
      context: makeContext(),
      aiResult: makeAiResult(),
      validationResult: makeValidationResult([makeFinding()]),
      outcome: 'COMPLETED',
    });

    expect(result).toEqual({
      outcome: 'COMPLETED',
      checkRunId: 7001,
      githubReviewId: 9001,
      inlineCommentsPublished: 1,
      inlineFallbackToSummary: false,
    });

    expect(githubClient.createOrUpdateCheckRun).toHaveBeenCalledWith(
      expect.objectContaining({
        name: CHECK_RUN_NAME,
        status: 'completed',
        conclusion: 'neutral',
      }),
    );

    expect(githubClient.createPullRequestReview).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'COMMENT',
        commitId: 'abcdef1234567890abcdef1234567890abcdef12',
        comments: [
          expect.objectContaining({
            path: 'src/db.ts',
            line: 12,
            side: 'RIGHT',
          }),
        ],
      }),
    );
  });

  it('skips creating a PR review when zero inline findings exist', async () => {
    const githubClient = makeGitHubClient();
    const publisher = new GitHubReviewPublisher({ githubClient });

    const result = await publisher.publishReview({
      ref: { installationId: 10, owner: 'acme', repo: 'app', pullNumber: 5 },
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      reviewId: 'rev-2',
      correlationId: 'corr-2',
      reviewProfileVersion: '1.0.0',
      context: makeContext(),
      aiResult: makeAiResult(),
      validationResult: makeValidationResult([]),
      outcome: 'COMPLETED_NO_FINDINGS',
    });

    expect(result).toEqual({
      outcome: 'COMPLETED_NO_FINDINGS',
      checkRunId: 7001,
      inlineCommentsPublished: 0,
      inlineFallbackToSummary: false,
    });
    expect(githubClient.createPullRequestReview).not.toHaveBeenCalled();
  });

  it('falls back to updating Check Run in-place when PR review creation fails with HTTP 422', async () => {
    const createOrUpdateCheckRun = vi
      .fn<GitHubClient['createOrUpdateCheckRun']>()
      .mockResolvedValueOnce({ checkRunId: 7001 })
      .mockResolvedValueOnce({ checkRunId: 7001 });
    const createPullRequestReview = vi.fn().mockRejectedValue(
      new AppError({
        code: 'PUBLICATION_FAILED',
        statusCode: 422,
        retryClass: 'permanent',
        message: 'Unprocessable inline line position',
      }),
    );

    const githubClient = makeGitHubClient({
      createOrUpdateCheckRun,
      createPullRequestReview,
    });
    const metricsIncrement = vi.fn();
    const publisher = new GitHubReviewPublisher({
      githubClient,
      metrics: { emit: vi.fn(), increment: metricsIncrement },
      logger: createLogger({ level: 'error', sink: () => undefined }),
    });

    const result = await publisher.publishReview({
      ref: { installationId: 10, owner: 'acme', repo: 'app', pullNumber: 5 },
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      reviewId: 'rev-3',
      correlationId: 'corr-3',
      reviewProfileVersion: '1.0.0',
      context: makeContext(),
      aiResult: makeAiResult(),
      validationResult: makeValidationResult([makeFinding()]),
      outcome: 'COMPLETED',
    });

    expect(result).toEqual({
      outcome: 'PARTIAL',
      checkRunId: 7001,
      inlineCommentsPublished: 0,
      inlineFallbackToSummary: true,
    });
    expect(metricsIncrement).toHaveBeenCalledWith('GitHubValidationRejected422');
    expect(createOrUpdateCheckRun).toHaveBeenCalledTimes(2);
    expect(createOrUpdateCheckRun.mock.calls[1]?.[0]).toMatchObject({
      checkRunId: 7001,
      conclusion: 'neutral',
    });
    expect(String(createOrUpdateCheckRun.mock.calls[1]?.[0]?.text)).toContain(
      'inline_comments_rejected_422_fallback_to_summary',
    );
  });

  it('rethrows rate-limit or permission errors instead of masking them', async () => {
    const githubClient = makeGitHubClient({
      createPullRequestReview: vi.fn().mockRejectedValue(
        new AppError({
          code: 'GITHUB_RATE_LIMITED',
          statusCode: 429,
          retryAfterSeconds: 30,
          message: 'Rate limited',
        }),
      ),
    });

    const publisher = new GitHubReviewPublisher({ githubClient });

    let caught: unknown;
    try {
      await publisher.publishReview({
        ref: { installationId: 10, owner: 'acme', repo: 'app', pullNumber: 5 },
        headSha: 'abcdef1234567890abcdef1234567890abcdef12',
        reviewId: 'rev-4',
        correlationId: 'corr-4',
        reviewProfileVersion: '1.0.0',
        context: makeContext(),
        aiResult: makeAiResult(),
        validationResult: makeValidationResult([makeFinding()]),
        outcome: 'COMPLETED',
      });
    } catch (error) {
      caught = error;
    }

    expect(isAppError(caught)).toBe(true);
    if (isAppError(caught)) {
      expect(caught.code).toBe('GITHUB_RATE_LIMITED');
    }
  });
});
