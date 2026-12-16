import { describe, expect, it } from 'vitest';
import { CuratedLearningResourceCatalogue } from '../../../../src/adapters/resources/curated-learning-resource.catalogue.js';
import { FindingValidationService } from '../../../../src/application/review-orchestrator/finding-validation.service.js';
import type { CandidateFinding } from '../../../../src/domain/finding/types.js';
import type {
  PreparedPullRequestContext,
  PreparedReviewFile,
} from '../../../../src/domain/review/context.types.js';
import { parseUnifiedDiffPatch } from '../../../../src/domain/review/diff-parser.js';
import { createLogger } from '../../../../src/shared/logger.js';

function makeContext(): PreparedPullRequestContext {
  const patch = [
    '@@ -1,2 +1,4 @@',
    ' export function runUser(input: string) {',
    '+  return eval(input);',
    '+  // helper line',
    ' }',
  ].join('\n');

  const file: PreparedReviewFile = {
    path: 'src/eval.ts',
    status: 'modified',
    language: 'typescript',
    additions: 2,
    deletions: 0,
    patch,
    parsedDiff: parseUnifiedDiffPatch(patch),
    surroundingContext: null,
    priorityScore: 95,
    estimatedTokens: 60,
  };

  return {
    ref: { installationId: 11, owner: 'acme', repo: 'svc', pullNumber: 3 },
    snapshot: {
      number: 3,
      title: 'Add runner',
      body: null,
      state: 'open',
      draft: false,
      baseRef: 'main',
      baseSha: '1111111111111111111111111111111111111111',
      headRef: 'feat/eval',
      headSha: '2222222222222222222222222222222222222222',
      authorLogin: 'dev',
    },
    files: [file],
    skippedFiles: [],
    totalChangedLines: 2,
    totalEstimatedTokens: 60,
    isPartial: false,
    partialReasons: [],
  };
}

describe('FindingValidationService', () => {
  it('validates, deduplicates, attaches curated resources, strips hallucinated IDs, and logs safely', async () => {
    const logLines: string[] = [];
    const logger = createLogger({
      level: 'info',
      sink: (line) => {
        logLines.push(line);
      },
    });

    const service = new FindingValidationService({
      resourceCatalogue: new CuratedLearningResourceCatalogue(),
      logger,
    });

    const staticEval: CandidateFinding = {
      schema_version: '1.0',
      finding_id: '1'.repeat(24),
      rule_id: 'builtin.ts.dynamic-code-eval',
      category: 'security',
      severity: 'high',
      confidence: 0.92,
      title: 'Avoid dynamic code evaluation via eval()',
      path: 'src/eval.ts',
      line_start: 2,
      line_end: 2,
      side: 'RIGHT',
      evidence: 'Added line 2: return eval(input);',
      problem: 'eval() runs arbitrary JS.',
      impact: 'Remote code execution.',
      recommendation: 'Avoid eval().',
      code_example: null,
      cwe_id: 'CWE-95',
      owasp_reference: 'A03:2021',
      resource_ids: ['code-injection-prevention'],
      source: ['static-analysis'],
      requires_human_confirmation: true,
    };

    const aiEval: CandidateFinding = {
      schema_version: '1.0',
      finding_id: '2'.repeat(24),
      rule_id: 'CWE-95',
      category: 'security',
      severity: 'critical',
      confidence: 0.96,
      title: 'User-controlled input executed via eval()',
      path: 'src/eval.ts',
      line_start: 2,
      line_end: 2,
      side: 'RIGHT',
      evidence: 'return eval(input);',
      problem: 'Untrusted input string reaches eval() directly.',
      impact: 'Arbitrary code execution in application process.',
      recommendation: 'Replace eval() with safe expression parsing.',
      code_example: 'const parsed = parseSafeExpression(input);',
      cwe_id: 'CWE-95',
      owasp_reference: 'A03:2021',
      resource_ids: ['hallucinated-nonexistent-resource'],
      source: ['ai'],
      requires_human_confirmation: true,
    };

    const hallucinatedPath: CandidateFinding = {
      ...aiEval,
      finding_id: '3'.repeat(24),
      path: 'src/nonexistent.ts',
    };

    const result = await service.validateAndSelect({
      reviewId: 'rev-101',
      correlationId: 'corr-101',
      context: makeContext(),
      candidateFindings: [staticEval, aiEval, hallucinatedPath],
      isPartialReview: false,
      abstained: false,
    });

    expect(result.totalInputCandidates).toBe(3);
    expect(result.rejectedFindings).toHaveLength(1);
    expect(result.rejectedFindings[0]?.reason).toBe('path_not_in_pr');
    expect(result.mergedDuplicatesCount).toBe(1);
    expect(result.publishedFindings).toHaveLength(1);

    const published = result.publishedFindings[0];
    expect(published?.placement).toBe('inline');
    expect(published?.source).toEqual(['ai', 'static-analysis']);
    expect(published?.severity).toBe('critical');
    expect(published?.resource_ids).toEqual(['code-injection-prevention']);
    expect(published?.resources[0]?.id).toBe('code-injection-prevention');
    expect(published?.resource_ids).not.toContain('hallucinated-nonexistent-resource');

    const logs = logLines.join('\n');
    expect(logs).toContain('"published_findings":1');
    expect(logs).not.toContain('return eval(input)');
  });
});
