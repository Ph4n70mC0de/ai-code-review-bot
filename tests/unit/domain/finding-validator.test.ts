import { describe, expect, it } from 'vitest';
import type { CandidateFinding } from '../../../src/domain/finding/types.js';
import { validateCandidateFindings } from '../../../src/domain/finding/validator.js';
import type {
  PreparedPullRequestContext,
  PreparedReviewFile,
} from '../../../src/domain/review/context.types.js';
import { parseUnifiedDiffPatch } from '../../../src/domain/review/diff-parser.js';

function makeContext(): PreparedPullRequestContext {
  const patch = [
    '@@ -10,2 +10,3 @@',
    ' export function getUser(id: string) {',
    '+  const sql = `SELECT * FROM users WHERE id = ${id}`;',
    '   return db.query(sql);',
    ' }',
  ].join('\n');

  const file: PreparedReviewFile = {
    path: 'src/db/users.ts',
    status: 'modified',
    language: 'typescript',
    additions: 1,
    deletions: 0,
    patch,
    parsedDiff: parseUnifiedDiffPatch(patch),
    surroundingContext: 'function helperCheck(raw: string) { return legacyEscape(raw); }',
    priorityScore: 90,
    estimatedTokens: 120,
  };

  return {
    ref: { installationId: 1, owner: 'acme', repo: 'app', pullNumber: 7 },
    snapshot: {
      number: 7,
      title: 'Update user query',
      body: null,
      state: 'open',
      draft: false,
      baseRef: 'main',
      baseSha: '1111111111111111111111111111111111111111',
      headRef: 'feat/users',
      headSha: '2222222222222222222222222222222222222222',
      authorLogin: 'alice',
    },
    files: [file],
    skippedFiles: [],
    totalChangedLines: 1,
    totalEstimatedTokens: 120,
    isPartial: false,
    partialReasons: [],
  };
}

function makeCandidate(overrides: Partial<CandidateFinding> = {}): CandidateFinding {
  return {
    schema_version: '1.0',
    finding_id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    category: 'security',
    severity: 'high',
    confidence: 0.93,
    title: 'Potential SQL injection <script>alert(1)</script>',
    path: 'src/db/users.ts',
    line_start: 11,
    line_end: 11,
    side: 'RIGHT',
    evidence: 'const sql = `SELECT * FROM users WHERE id = ${id}`;',
    problem: 'Interpolates untrusted input [phish](https://evil.example).',
    impact: 'Alters SQL query semantics.',
    recommendation: 'Use parameterized db.query placeholders.',
    code_example: null,
    cwe_id: 'CWE-89',
    owasp_reference: 'A03:2021',
    resource_ids: ['sql-injection-prevention'],
    source: ['ai'],
    requires_human_confirmation: true,
    ...overrides,
  };
}

describe('validateCandidateFindings', () => {
  it('accepts valid diff-mapped findings as inlineEligible and sanitizes output text', () => {
    const context = makeContext();
    const result = validateCandidateFindings([makeCandidate()], context);

    expect(result.rejectedFindings).toHaveLength(0);
    expect(result.validFindings).toHaveLength(1);

    const validated = result.validFindings[0];
    expect(validated?.inlineEligible).toBe(true);
    expect(validated?.language).toBe('typescript');
    expect(validated?.title).toContain('&lt;script&gt;');
    expect(validated?.title).not.toContain('<script>');
    expect(validated?.problem).not.toContain('https://evil.example');
  });

  it('rejects schema-invalid candidates, path traversal attempts, and files outside the PR', () => {
    const context = makeContext();
    const result = validateCandidateFindings(
      [
        { invalid: true },
        makeCandidate({ path: '../etc/passwd' }),
        makeCandidate({ path: '/absolute/path.ts' }),
        makeCandidate({ path: 'src/other-file.ts' }),
        makeCandidate({ evidence: 'bad' }),
      ],
      context,
    );

    expect(result.validFindings).toHaveLength(0);
    expect(result.rejectedFindings.map((r) => r.reason)).toEqual([
      'schema_invalid',
      'path_traversal_or_invalid',
      'path_traversal_or_invalid',
      'path_not_in_pr',
      'weak_evidence',
    ]);
  });

  it('downgrades unmapped lines with grounded surrounding context to summary-only and rejects hallucinated unmapped lines', () => {
    const context = makeContext();

    const groundedOutsideHunk = makeCandidate({
      finding_id: 'bbbbbbbbbbbbbbbbbbbbbbbb',
      line_start: 99,
      line_end: 99,
      evidence: 'return legacyEscape(raw);',
    });

    const ungroundedHallucination = makeCandidate({
      finding_id: 'cccccccccccccccccccccccc',
      line_start: 250,
      line_end: 252,
      evidence: 'phantomDangerousSink(totallyFakeVariable)',
    });

    const result = validateCandidateFindings(
      [groundedOutsideHunk, ungroundedHallucination],
      context,
    );

    expect(result.validFindings).toHaveLength(1);
    expect(result.validFindings[0]?.inlineEligible).toBe(false);
    expect(result.validFindings[0]?.locationDowngradeReason).toBe('line_outside_diff_hunk');

    expect(result.rejectedFindings).toHaveLength(1);
    expect(result.rejectedFindings[0]?.reason).toBe('unmapped_line_and_ungrounded_evidence');
  });

  it('rejects fabricated inline-eligible AI High/Critical evidence while accepting grounded or target-line-referenced evidence', () => {
    const context = makeContext();
    const grounded = makeCandidate({
      finding_id: 'dddddddddddddddddddddddd',
      evidence: 'The changed query concatenates an untrusted user id into a SQL statement.',
    });
    const fabricated = makeCandidate({
      finding_id: 'eeeeeeeeeeeeeeeeeeeeeeee',
      evidence: 'Remote buffer overflow corrupts kernel heap allocator metadata.',
    });
    const trivial = makeCandidate({
      finding_id: 'ffffffffffffffffffffffff',
      evidence: 'bad bug',
    });

    const result = validateCandidateFindings([grounded, fabricated, trivial], context);
    expect(result.validFindings).toHaveLength(1);
    expect(result.validFindings[0]?.finding_id).toBe('dddddddddddddddddddddddd');
    expect(result.rejectedFindings).toHaveLength(2);
    expect(result.rejectedFindings.map((r) => r.reason)).toEqual([
      'weak_evidence',
      'weak_evidence',
    ]);
  });
});
