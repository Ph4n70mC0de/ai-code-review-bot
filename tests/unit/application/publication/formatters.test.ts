import { describe, expect, it } from 'vitest';
import {
  CHECK_RUN_NAME,
  MAX_CHECK_RUN_TEXT_CHARS,
  MAX_INLINE_COMMENT_CHARS,
  formatCheckRunOutput,
  formatConsolidatedReviewBody,
  formatInlineCommentBody,
} from '../../../../src/application/publication/formatters.js';
import type { ExecuteAiReviewResult } from '../../../../src/application/review-orchestrator/ai-review.service.js';
import type { ValidateAndSelectResult } from '../../../../src/application/review-orchestrator/finding-validation.service.js';
import type { EnrichedFinding } from '../../../../src/domain/policies/publication-policy.js';
import type { PreparedPullRequestContext } from '../../../../src/domain/review/context.types.js';
import type { LearningResource } from '../../../../src/schemas/learning-resource.schema.js';

function makeResource(overrides: Partial<LearningResource> = {}): LearningResource {
  return {
    id: 'sql-injection-prevention',
    title: 'OWASP SQL Injection Prevention Cheat Sheet',
    categories: ['security'],
    languages: [],
    cweIds: ['CWE-89'],
    owaspReferences: ['A03:2021'],
    whyRelevant: 'Explains parameterized queries to avoid query manipulation.',
    url: 'https://cheatsheetseries.owasp.org/cheatsheets/SQL_Injection_Prevention_Cheat_Sheet.html',
    lastReviewed: '2026-12-16',
    catalogueVersion: '1.0.0',
    ...overrides,
  };
}

function makeEnrichedFinding(overrides: Partial<EnrichedFinding> = {}): EnrichedFinding {
  return {
    schema_version: '1.0',
    finding_id: 'a'.repeat(24),
    rule_id: 'builtin.ts.sql-interpolation',
    category: 'security',
    severity: 'high',
    confidence: 0.93,
    title: 'Potential SQL injection in user lookup',
    path: 'src/db/users.ts',
    line_start: 14,
    line_end: 14,
    side: 'RIGHT',
    evidence: 'db.query(`SELECT * FROM users WHERE id = ${userId}`)',
    problem: 'Interpolates user input directly into the SQL query.',
    impact: 'An attacker may alter the SQL statement and read restricted rows.',
    recommendation: 'Use parameterized query placeholders.',
    code_example: 'await db.query("SELECT * FROM users WHERE id = $1", [userId]);',
    cwe_id: 'CWE-89',
    owasp_reference: 'A03:2021',
    resource_ids: ['sql-injection-prevention'],
    source: ['ai', 'static-analysis'],
    requires_human_confirmation: true,
    inlineEligible: true,
    language: 'typescript',
    resources: [makeResource()],
    placement: 'inline',
    ...overrides,
  };
}

function makeContext(
  overrides: Partial<PreparedPullRequestContext> = {},
): PreparedPullRequestContext {
  return {
    ref: { installationId: 1, owner: 'acme', repo: 'app', pullNumber: 7 },
    snapshot: {
      number: 7,
      title: 'Add user query',
      body: null,
      state: 'open',
      draft: false,
      baseRef: 'main',
      baseSha: '1111111111111111111111111111111111111111',
      headRef: 'feat/query',
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      authorLogin: 'alice',
    },
    files: [],
    skippedFiles: [{ path: 'package-lock.json', reason: 'lockfile_or_vendor' }],
    totalChangedLines: 12,
    totalEstimatedTokens: 200,
    isPartial: false,
    partialReasons: [],
    ...overrides,
  };
}

function makeAiResult(overrides: Partial<ExecuteAiReviewResult> = {}): ExecuteAiReviewResult {
  return {
    status: 'completed',
    aiStatus: 'completed',
    promptVersion: '1.0.0',
    summary: 'Reviewed 1 file cleanly.',
    staticResult: {
      status: 'completed',
      findings: [],
      reports: [{ engine: 'builtin', status: 'completed', durationMs: 4, findingsCount: 1 }],
    },
    staticFindings: [],
    aiFindings: [],
    candidateFindings: [],
    usage: {
      provider: 'openai',
      model: 'gpt-4.1-mini',
      promptVersion: '1.0.0',
      inputTokens: 500,
      outputTokens: 120,
      totalTokens: 620,
      estimatedCostUsd: 0.000392,
      durationMs: 300,
      repairAttempts: 0,
    },
    partialReasons: [],
    truncatedFilePaths: [],
    abstained: false,
    abstentionReason: null,
    ...overrides,
  };
}

describe('GitHub publication formatters', () => {
  it('formats inline comment matching Section 14.2 template and caps length', () => {
    const finding = makeEnrichedFinding();
    const body = formatInlineCommentBody(finding);

    expect(body).toContain('**[HIGH] Potential SQL injection in user lookup — CWE-89**');
    expect(body).toContain('**Why this matters**');
    expect(body).toContain('**Suggested improvement**');
    expect(body).toContain('await db.query("SELECT * FROM users WHERE id = $1", [userId]);');
    expect(body).toContain('**Learn more**');
    expect(body).toContain(
      '[OWASP SQL Injection Prevention Cheat Sheet](https://cheatsheetseries.owasp.org/cheatsheets/SQL_Injection_Prevention_Cheat_Sheet.html)',
    );
    expect(body).toContain(
      'automated advisory; please verify against the surrounding application context',
    );
    expect(body.length).toBeLessThanOrEqual(MAX_INLINE_COMMENT_CHARS);

    const oversized = formatInlineCommentBody(
      makeEnrichedFinding({
        problem: 'x'.repeat(2500),
        impact: 'y'.repeat(2500),
        recommendation: 'z'.repeat(2500),
      }),
    );
    expect(oversized.length).toBeLessThanOrEqual(MAX_INLINE_COMMENT_CHARS);
  });

  it('formats consolidated review body cleanly for full and partial reviews', () => {
    const body = formatConsolidatedReviewBody({
      publishedCount: 2,
      inlineCount: 1,
      summaryOnlyCount: 1,
      headSha: 'abcdef1234567890abcdef1234567890abcdef12',
      isPartial: true,
    });

    expect(body).toContain(CHECK_RUN_NAME);
    expect(body).toContain('partial review');
    expect(body).toContain('abcdef1');
    expect(body).toContain('advisory');
  });

  it('formats Check Run output with all 6 Section 14.1 sections, limitations, resources, and metadata', () => {
    const highFinding = makeEnrichedFinding();
    const mediumFinding = makeEnrichedFinding({
      finding_id: 'b'.repeat(24),
      category: 'correctness',
      severity: 'medium',
      confidence: 0.85,
      title: 'Unchecked null return from repository lookup',
      path: 'src/service/user-service.ts',
      line_start: 28,
      line_end: 28,
      cwe_id: null,
      code_example: null,
      resources: [
        makeResource({
          id: 'typescript-type-safety',
          title: 'TypeScript Handbook: Narrowing and Type Safety',
          url: 'https://www.typescriptlang.org/docs/handbook/2/narrowing.html',
          whyRelevant: 'Covers safe runtime narrowing and null checks.',
        }),
      ],
      placement: 'summary',
    });

    const validationResult: ValidateAndSelectResult = {
      inlineFindings: [highFinding],
      summaryOnlyFindings: [mediumFinding],
      publishedFindings: [highFinding, mediumFinding],
      suppressedFindings: [],
      checkRunConclusion: 'neutral',
      countsBySeverity: { critical: 0, high: 1, medium: 1, low: 0, informational: 0 },
      countsByCategory: {
        correctness: 1,
        security: 1,
        performance: 0,
        reliability: 0,
        maintainability: 0,
        testing: 0,
        api_design: 0,
      },
      rejectedFindings: [],
      mergedDuplicatesCount: 1,
      catalogueVersion: '1.0.0',
      totalInputCandidates: 3,
    };

    const output = formatCheckRunOutput({
      reviewProfileVersion: '1.0.0',
      context: makeContext({
        isPartial: true,
        partialReasons: ['file_budget_reached'],
      }),
      aiResult: makeAiResult({
        status: 'partial',
        partialReasons: ['file_budget_reached', 'prompt_context_truncated'],
        truncatedFilePaths: ['src/large.ts'],
      }),
      validationResult,
      extraLimitations: ['inline_comments_rejected_422_fallback_to_summary'],
    });

    expect(output.title).toContain('2 findings');
    expect(output.summary).toContain('advisory');
    expect(output.text).toContain('## Summary');
    expect(output.text).toContain('## High-priority findings');
    expect(output.text).toContain('## Other findings');
    expect(output.text).toContain('## Analysis limitations');
    expect(output.text).toContain('package-lock.json');
    expect(output.text).toContain('inline_comments_rejected_422_fallback_to_summary');
    expect(output.text).toContain('## Learning resources');
    expect(output.text).toContain('## Review metadata');
    expect(output.text).toContain('abcdef1234567890abcdef1234567890abcdef12');
    expect(output.text).toContain('gpt-4.1-mini');
    expect(output.text.length).toBeLessThanOrEqual(MAX_CHECK_RUN_TEXT_CHARS);
  });
});
