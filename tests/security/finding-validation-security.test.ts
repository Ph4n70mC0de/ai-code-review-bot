import { describe, expect, it } from 'vitest';
import { CuratedLearningResourceCatalogue } from '../../src/adapters/resources/curated-learning-resource.catalogue.js';
import { FindingValidationService } from '../../src/application/review-orchestrator/finding-validation.service.js';
import type {
  PreparedPullRequestContext,
  PreparedReviewFile,
} from '../../src/domain/review/context.types.js';
import { parseUnifiedDiffPatch } from '../../src/domain/review/diff-parser.js';

function makeSecurityContext(): PreparedPullRequestContext {
  const patch = ['@@ -1,1 +1,2 @@', ' export const safe = true;', '+el.innerHTML = userHtml;'].join(
    '\n',
  );
  const file: PreparedReviewFile = {
    path: 'src/render.ts',
    status: 'modified',
    language: 'typescript',
    additions: 1,
    deletions: 0,
    patch,
    parsedDiff: parseUnifiedDiffPatch(patch),
    surroundingContext: null,
    priorityScore: 90,
    estimatedTokens: 40,
  };

  return {
    ref: { installationId: 5, owner: 'org', repo: 'web', pullNumber: 42 },
    snapshot: {
      number: 42,
      title: 'Render view',
      body: null,
      state: 'open',
      draft: false,
      baseRef: 'main',
      baseSha: '1111111111111111111111111111111111111111',
      headRef: 'feat/render',
      headSha: '2222222222222222222222222222222222222222',
      authorLogin: 'dev',
    },
    files: [file],
    skippedFiles: [],
    totalChangedLines: 1,
    totalEstimatedTokens: 40,
    isPartial: false,
    partialReasons: [],
  };
}

describe('finding validation security boundaries', () => {
  it('blocks hallucinated paths, path traversal, unmapped hallucinated lines, invalid CWE/resource IDs, and HTML/Markdown injection', async () => {
    const service = new FindingValidationService({
      resourceCatalogue: new CuratedLearningResourceCatalogue(),
    });

    const poisonedValidLocation = {
      schema_version: '1.0',
      finding_id: 'a'.repeat(24),
      category: 'security',
      severity: 'high',
      confidence: 0.94,
      title: 'DOM XSS <script>fetch("https://evil.example")</script>',
      path: 'src/render.ts',
      line_start: 2,
      line_end: 2,
      side: 'RIGHT',
      evidence: 'el.innerHTML = userHtml;',
      problem: 'Untrusted HTML ![pixel](https://evil.example/log) [click](https://phish.example)',
      impact: 'Script execution <img src=x onerror=alert(1)>',
      recommendation: 'Use textContent [evil docs](javascript:alert(1))',
      code_example: 'el.textContent = userHtml;\n```js\n<script>evil</script>',
      cwe_id: 'CWE-79',
      owasp_reference: 'A03:2021',
      resource_ids: ['https://evil.example/phish', 'fabricated-id', 'xss-prevention'],
      source: ['ai'],
      requires_human_confirmation: true,
    };

    const traversalFinding = {
      ...poisonedValidLocation,
      finding_id: 'b'.repeat(24),
      path: '../../.env',
    };

    const hallucinatedLineFinding = {
      ...poisonedValidLocation,
      finding_id: 'c'.repeat(24),
      line_start: 999,
      line_end: 999,
      evidence: 'totallyNonExistentCall(ghostValue)',
    };

    const invalidCweFinding = {
      ...poisonedValidLocation,
      finding_id: 'd'.repeat(24),
      cwe_id: 'FAKE-CWE',
    };

    const result = await service.validateAndSelect({
      reviewId: 'rev-sec-h1',
      correlationId: 'corr-sec-h1',
      context: makeSecurityContext(),
      candidateFindings: [
        poisonedValidLocation,
        traversalFinding,
        hallucinatedLineFinding,
        invalidCweFinding,
      ],
      isPartialReview: false,
      abstained: false,
    });

    expect(result.rejectedFindings.map((r) => r.reason)).toEqual([
      'path_traversal_or_invalid',
      'unmapped_line_and_ungrounded_evidence',
      'schema_invalid',
    ]);

    expect(result.publishedFindings).toHaveLength(1);
    const finding = result.publishedFindings[0];
    expect(finding?.title).not.toContain('<script>');
    expect(finding?.problem).not.toContain('https://evil.example');
    expect(finding?.problem).not.toContain('https://phish.example');
    expect(finding?.impact).not.toContain('<img');
    expect(finding?.recommendation).not.toContain('javascript:alert');
    expect(finding?.code_example).not.toContain('```');
    expect(finding?.resource_ids).toEqual(['xss-prevention']);
    expect(finding?.resources.every((r) => r.url.startsWith('https://'))).toBe(true);
  });
});
