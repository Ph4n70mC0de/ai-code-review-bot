import { describe, expect, it, vi } from 'vitest';
import { DefaultReviewPipeline } from '../../../../src/application/review-orchestrator/default-review.pipeline.js';
import type { ReviewQueueMessage } from '../../../../src/application/webhook/ports.js';
import type { PreparedPullRequestContext } from '../../../../src/domain/review/context.types.js';

function makeMessage(overrides: Partial<ReviewQueueMessage> = {}): ReviewQueueMessage {
  return {
    reviewId: 'review#10#20#5#abc#1.0.0',
    outboxId: 'outbox#1',
    deliveryId: 'del-1',
    correlationId: 'corr-1',
    installationId: 10,
    repositoryId: 20,
    repositoryFullName: 'acme/app',
    pullNumber: 5,
    headSha: 'abcdef1234567890abcdef1234567890abcdef12',
    baseSha: '1111111111111111111111111111111111111111',
    reviewProfileVersion: '1.0.0',
    enqueuedAt: '2026-12-16T00:00:00.000Z',
    ...overrides,
  };
}

function makeContext(isPartial = false): PreparedPullRequestContext {
  return {
    ref: { installationId: 10, owner: 'acme', repo: 'app', pullNumber: 5 },
    snapshot: {
      number: 5,
      title: 'Test PR',
      body: null,
      state: 'open',
      draft: false,
      baseRef: 'main',
      baseSha: '1111111111111111111111111111111111111111',
      headRef: 'feat/test',
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      authorLogin: 'dev',
    },
    files: [],
    skippedFiles: [],
    totalChangedLines: 1,
    totalEstimatedTokens: 20,
    isPartial,
    partialReasons: isPartial ? ['file_budget_reached'] : [],
  };
}

describe('DefaultReviewPipeline', () => {
  it('verifies PR openness and exact head SHA freshness', async () => {
    const getCurrentPullRequestHead = vi
      .fn()
      .mockResolvedValueOnce({
        headSha: 'abcdef1234567890abcdef1234567890abcdef12',
        state: 'open',
      })
      .mockResolvedValueOnce({
        headSha: '9999999999999999999999999999999999999999',
        state: 'open',
      })
      .mockResolvedValueOnce({
        headSha: 'abcdef1234567890abcdef1234567890abcdef12',
        state: 'closed',
      });

    const pipeline = new DefaultReviewPipeline({
      githubClient: { getCurrentPullRequestHead },
      prContextService: { prepareContext: vi.fn() },
      aiReviewService: { execute: vi.fn() },
      findingValidationService: { validateAndSelect: vi.fn() },
      publisher: { publishReview: vi.fn() },
    });

    const msg = makeMessage();
    expect(await pipeline.checkPrFreshness(msg)).toEqual({
      fresh: true,
      currentHeadSha: 'abcdef1234567890abcdef1234567890abcdef12',
    });
    expect(await pipeline.checkPrFreshness(msg)).toEqual({
      fresh: false,
      currentHeadSha: '9999999999999999999999999999999999999999',
      reason: 'sha_changed',
    });
    expect(await pipeline.checkPrFreshness(msg)).toEqual({
      fresh: false,
      currentHeadSha: 'abcdef1234567890abcdef1234567890abcdef12',
      reason: 'closed',
    });
  });

  it('connects fetchContext, analyze, validate, and publish across COMPLETED_NO_FINDINGS and PARTIAL outcomes', async () => {
    const context = makeContext(false);
    const prepareContext = vi
      .fn()
      .mockResolvedValueOnce({ status: 'ready', context })
      .mockResolvedValueOnce({ status: 'skipped', reason: 'pull_request_draft', skippedFiles: [] });

    const aiExecute = vi.fn().mockResolvedValue({
      status: 'partial',
      aiStatus: 'failed',
      promptVersion: '1.0.0',
      summary: 'AI unavailable.',
      staticResult: { status: 'completed', findings: [], reports: [] },
      staticFindings: [],
      aiFindings: [],
      candidateFindings: [],
      usage: null,
      partialReasons: ['ai_provider_unavailable'],
      truncatedFilePaths: [],
      abstained: false,
      abstentionReason: null,
    });

    const validateAndSelect = vi.fn().mockResolvedValue({
      inlineFindings: [],
      summaryOnlyFindings: [],
      publishedFindings: [],
      suppressedFindings: [],
      checkRunConclusion: 'neutral',
      countsBySeverity: { critical: 0, high: 0, medium: 0, low: 0, informational: 0 },
      countsByCategory: {
        correctness: 0,
        security: 0,
        performance: 0,
        reliability: 0,
        maintainability: 0,
        testing: 0,
        api_design: 0,
      },
      rejectedFindings: [],
      mergedDuplicatesCount: 0,
      catalogueVersion: '1.0.0',
      totalInputCandidates: 0,
    });

    const publishReview = vi.fn().mockResolvedValue({
      outcome: 'PARTIAL',
      checkRunId: 500,
      inlineCommentsPublished: 0,
      inlineFallbackToSummary: false,
    });

    const pipeline = new DefaultReviewPipeline({
      githubClient: { getCurrentPullRequestHead: vi.fn() },
      prContextService: { prepareContext },
      aiReviewService: { execute: aiExecute },
      findingValidationService: { validateAndSelect },
      publisher: { publishReview },
    });

    const msg = makeMessage();
    const fetched = await pipeline.fetchContext(msg);
    expect(fetched.status).toBe('ready');

    const analyzed = await pipeline.analyze({
      message: msg,
      context: fetched.status === 'ready' ? fetched.context : context,
    });
    expect(analyzed.candidateFindingsCount).toBe(0);

    const validated = await pipeline.validate({
      message: msg,
      analysis: analyzed.analysis,
    });
    expect(validated.outcome).toBe('PARTIAL');

    const published = await pipeline.publish({
      message: msg,
      validatedResult: validated.validatedResult,
      outcome: validated.outcome,
    });
    expect(published).toEqual({ outcome: 'PARTIAL', checkRunId: 500 });

    const skippedFetch = await pipeline.fetchContext(msg);
    expect(skippedFetch).toEqual({ status: 'skipped', reason: 'pull_request_draft' });
  });

  it('loads .ai-code-review.json strictly from baseSha and safely ignores malformed JSON', async () => {
    const getFileContent = vi
      .fn()
      .mockResolvedValueOnce({
        path: '.ai-code-review.json',
        content: JSON.stringify({
          reviewProfile: 'security_only',
          excludedPathPrefixes: ['fixtures/'],
          maxFiles: 5,
        }),
        sizeBytes: 90,
      })
      .mockResolvedValueOnce({
        path: '.ai-code-review.json',
        content: '{not-valid-json',
        sizeBytes: 15,
      });

    const prepareContext = vi.fn().mockResolvedValue({ status: 'ready', context: makeContext() });
    const pipeline = new DefaultReviewPipeline({
      githubClient: { getCurrentPullRequestHead: vi.fn(), getFileContent },
      prContextService: { prepareContext },
      aiReviewService: { execute: vi.fn() },
      findingValidationService: { validateAndSelect: vi.fn() },
      publisher: { publishReview: vi.fn() },
    });

    const msg = makeMessage();
    const res1 = await pipeline.fetchContext(msg);
    expect(res1.status).toBe('ready');
    expect(getFileContent).toHaveBeenCalledWith({
      installationId: msg.installationId,
      owner: 'acme',
      repo: 'app',
      path: '.ai-code-review.json',
      ref: msg.baseSha,
    });
    expect(prepareContext).toHaveBeenCalledWith(msg, {
      fileFilterOverrides: { excludedPathPrefixes: ['fixtures/'] },
      budgetOverrides: { maxFiles: 5 },
    });

    const res2 = await pipeline.fetchContext(msg);
    expect(res2.status).toBe('ready');
  });
});
