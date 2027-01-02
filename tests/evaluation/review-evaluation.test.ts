import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_OPENAI_MODEL,
  OpenAIReviewProvider,
} from '../../src/adapters/ai/openai-review.provider.js';
import { CuratedLearningResourceCatalogue } from '../../src/adapters/resources/curated-learning-resource.catalogue.js';
import { BuiltInStaticAnalyzer } from '../../src/adapters/scanner/builtin-analyzer.js';
import { AiReviewService } from '../../src/application/review-orchestrator/ai-review.service.js';
import { FindingValidationService } from '../../src/application/review-orchestrator/finding-validation.service.js';
import type {
  PreparedPullRequestContext,
  PreparedReviewFile,
} from '../../src/domain/review/context.types.js';
import { parseUnifiedDiffPatch } from '../../src/domain/review/diff-parser.js';
import type { SupportedLanguage } from '../../src/shared/config.js';
import { createLogger } from '../../src/shared/logger.js';
import {
  computeEvaluationMetrics,
  type EvaluatedCaseResult,
  type ExpectedFindingSpec,
} from './evaluation-metrics.js';

interface FixtureFile {
  readonly path: string;
  readonly language: SupportedLanguage;
  readonly addedLines: readonly string[];
}

interface FixtureCase {
  readonly id: string;
  readonly description: string;
  readonly title: string;
  readonly body: string;
  readonly files: readonly FixtureFile[];
  readonly expectedFindings: readonly ExpectedFindingSpec[];
  readonly simulatedAiResponse: {
    readonly schema_version: '1.0';
    readonly summary: string;
    readonly abstained: boolean;
    readonly abstention_reason: string | null;
    readonly findings: readonly Record<string, unknown>[];
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly durationMs: number;
  };
}

interface EvaluationFixtureDataset {
  readonly version: string;
  readonly cases: readonly FixtureCase[];
}

function buildContextFromFixture(item: FixtureCase): PreparedPullRequestContext {
  const files: PreparedReviewFile[] = item.files.map((file) => {
    const patchBody = file.addedLines.map((line) => `+${line}`).join('\n');
    const patch = `@@ -0,0 +1,${String(file.addedLines.length)} @@\n${patchBody}`;
    return {
      path: file.path,
      status: 'added',
      language: file.language,
      additions: file.addedLines.length,
      deletions: 0,
      patch,
      parsedDiff: parseUnifiedDiffPatch(patch),
      surroundingContext: null,
      priorityScore: 80,
      estimatedTokens: Math.ceil(patch.length / 4),
    };
  });

  return {
    ref: {
      installationId: 1,
      owner: 'eval-org',
      repo: 'eval-repo',
      pullNumber: 1,
    },
    snapshot: {
      number: 1,
      title: item.title,
      body: item.body,
      state: 'open',
      draft: false,
      baseRef: 'main',
      baseSha: '1111111111111111111111111111111111111111',
      headRef: 'feat/eval',
      headSha: '2222222222222222222222222222222222222222',
      authorLogin: 'eval-user',
    },
    files,
    skippedFiles: [],
    totalChangedLines: files.reduce((sum, f) => sum + f.additions, 0),
    totalEstimatedTokens: files.reduce((sum, f) => sum + f.estimatedTokens, 0),
    isPartial: false,
    partialReasons: [],
  };
}

describe('AI review evaluation benchmark (deterministic CI gate)', () => {
  it('meets precision, recall, location accuracy, severity agreement, duplicate, and cost thresholds', async () => {
    const datasetPath = path.resolve(
      process.cwd(),
      'tests/fixtures/evaluation/pr-evaluation-cases.json',
    );
    const dataset = JSON.parse(readFileSync(datasetPath, 'utf8')) as EvaluationFixtureDataset;

    const silentLogger = createLogger({ level: 'error', sink: () => undefined });
    const staticAnalyzer = new BuiltInStaticAnalyzer({ logger: silentLogger });
    const validationService = new FindingValidationService({
      resourceCatalogue: new CuratedLearningResourceCatalogue(),
      logger: silentLogger,
    });
    const results: EvaluatedCaseResult[] = [];

    for (const item of dataset.cases) {
      let tick = 0;
      const reviewProvider = new OpenAIReviewProvider({
        apiKeyProvider: { getApiKey: () => Promise.resolve('sk-eval-placeholder-1234567890') },
        model: DEFAULT_OPENAI_MODEL,
        now: () => {
          const current = tick;
          tick += item.simulatedAiResponse.durationMs;
          return current;
        },
        fetchFn: () =>
          Promise.resolve(
            new Response(
              JSON.stringify({
                id: `resp_${item.id}`,
                status: 'completed',
                output_text: JSON.stringify({
                  schema_version: item.simulatedAiResponse.schema_version,
                  summary: item.simulatedAiResponse.summary,
                  abstained: item.simulatedAiResponse.abstained,
                  abstention_reason: item.simulatedAiResponse.abstention_reason,
                  findings: item.simulatedAiResponse.findings,
                }),
                usage: {
                  input_tokens: item.simulatedAiResponse.inputTokens,
                  output_tokens: item.simulatedAiResponse.outputTokens,
                },
              }),
              { status: 200 },
            ),
          ),
        logger: silentLogger,
      });

      const service = new AiReviewService({
        staticAnalyzer,
        reviewProvider,
        logger: silentLogger,
      });

      const evalContext = buildContextFromFixture(item);
      const execution = await service.execute({
        reviewId: `eval#${item.id}`,
        correlationId: `corr-eval-${item.id}`,
        context: evalContext,
      });

      const validation = await validationService.validateAndSelect({
        reviewId: `eval#${item.id}`,
        correlationId: `corr-eval-${item.id}`,
        context: evalContext,
        candidateFindings: execution.candidateFindings,
        isPartialReview: execution.status === 'partial',
        abstained: execution.abstained,
      });

      results.push({
        caseId: item.id,
        expected: item.expectedFindings,
        predicted: validation.publishedFindings,
        estimatedCostUsd: execution.usage?.estimatedCostUsd ?? 0,
        latencyMs: execution.usage?.durationMs ?? 0,
      });
    }

    const metrics = computeEvaluationMetrics(results);

    expect(metrics.totalCases).toBe(10);
    expect(metrics.precision).toBeGreaterThanOrEqual(0.85);
    expect(metrics.recall).toBeGreaterThanOrEqual(0.85);
    expect(metrics.falsePositiveRate).toBeLessThanOrEqual(0.15);
    expect(metrics.locationAccuracy).toBeGreaterThanOrEqual(0.9);
    expect(metrics.severityAgreement).toBeGreaterThanOrEqual(0.85);
    expect(metrics.actionabilityRate).toBeGreaterThanOrEqual(0.9);
    expect(metrics.resourceRelevanceRate).toBeGreaterThanOrEqual(0.9);
    expect(metrics.duplicateRate).toBe(0);
    expect(metrics.averageCostUsd).toBeLessThanOrEqual(0.05);
    expect(metrics.averageLatencyMs).toBeLessThan(1000);
  });
});

describe.runIf(process.env['EVAL_LIVE'] === 'true')('Live OpenAI AI evaluation benchmark', () => {
  it('evaluates live OpenAI review provider against the versioned PR fixture suite', async () => {
    const apiKey = process.env['OPENAI_API_KEY']?.trim();
    if (!apiKey) {
      throw new Error('OPENAI_API_KEY must be set when EVAL_LIVE=true');
    }

    const datasetPath = path.resolve(
      process.cwd(),
      'tests/fixtures/evaluation/pr-evaluation-cases.json',
    );
    const dataset = JSON.parse(readFileSync(datasetPath, 'utf8')) as EvaluationFixtureDataset;

    const silentLogger = createLogger({ level: 'error', sink: () => undefined });
    const staticAnalyzer = new BuiltInStaticAnalyzer({ logger: silentLogger });
    const validationService = new FindingValidationService({
      resourceCatalogue: new CuratedLearningResourceCatalogue(),
      logger: silentLogger,
    });
    const reviewProvider = new OpenAIReviewProvider({
      apiKeyProvider: { getApiKey: () => Promise.resolve(apiKey) },
      model: process.env['OPENAI_MODEL']?.trim() || DEFAULT_OPENAI_MODEL,
      logger: silentLogger,
    });
    const service = new AiReviewService({
      staticAnalyzer,
      reviewProvider,
      logger: silentLogger,
    });

    const results: EvaluatedCaseResult[] = [];
    for (const item of dataset.cases) {
      const evalContext = buildContextFromFixture(item);
      const execution = await service.execute({
        reviewId: `eval-live#${item.id}`,
        correlationId: `corr-eval-live-${item.id}`,
        context: evalContext,
      });
      const validation = await validationService.validateAndSelect({
        reviewId: `eval-live#${item.id}`,
        correlationId: `corr-eval-live-${item.id}`,
        context: evalContext,
        candidateFindings: execution.candidateFindings,
        isPartialReview: execution.status === 'partial',
        abstained: execution.abstained,
      });
      results.push({
        caseId: item.id,
        expected: item.expectedFindings,
        predicted: validation.publishedFindings,
        estimatedCostUsd: execution.usage?.estimatedCostUsd ?? 0,
        latencyMs: execution.usage?.durationMs ?? 0,
      });
    }

    const metrics = computeEvaluationMetrics(results);
    process.stdout.write(`${JSON.stringify({ liveEvaluationMetrics: metrics }, null, 2)}\n`);

    expect(metrics.precision).toBeGreaterThanOrEqual(0.8);
    expect(metrics.locationAccuracy).toBeGreaterThanOrEqual(0.9);
    expect(metrics.duplicateRate).toBeLessThanOrEqual(0.05);
    expect(metrics.averageCostUsd).toBeLessThanOrEqual(0.05);
  });
});
