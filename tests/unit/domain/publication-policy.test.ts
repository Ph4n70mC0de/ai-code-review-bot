import { describe, expect, it } from 'vitest';
import type { ValidatedFinding } from '../../../src/domain/finding/validator.js';
import { selectFindingsForPublication } from '../../../src/domain/policies/publication-policy.js';
import type { LearningResource } from '../../../src/schemas/learning-resource.schema.js';

function makeEnrichedInput(
  overrides: Partial<ValidatedFinding> = {},
  resources: LearningResource[] = [],
): ValidatedFinding & { readonly resources: readonly LearningResource[] } {
  return {
    schema_version: '1.0',
    finding_id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    rule_id: 'CWE-89',
    category: 'security',
    severity: 'high',
    confidence: 0.92,
    title: 'Sample finding',
    path: 'src/a.ts',
    line_start: 10,
    line_end: 10,
    side: 'RIGHT',
    evidence: 'db.query(rawSql)',
    problem: 'Interpolated SQL.',
    impact: 'Data exposure.',
    recommendation: 'Use bound parameters.',
    code_example: null,
    cwe_id: 'CWE-89',
    owasp_reference: 'A03:2021',
    resource_ids: [],
    source: ['ai'],
    requires_human_confirmation: true,
    inlineEligible: true,
    language: 'typescript',
    resources,
    ...overrides,
  };
}

describe('selectFindingsForPublication', () => {
  it('enforces Section 9.3 confidence thresholds and places eligible findings into inline or summary', () => {
    const highInline = makeEnrichedInput({
      finding_id: '1'.repeat(24),
      severity: 'high',
      confidence: 0.86,
      inlineEligible: true,
    });
    const highWeakSuppressed = makeEnrichedInput({
      finding_id: '2'.repeat(24),
      severity: 'high',
      confidence: 0.84,
      inlineEligible: true,
    });
    const mediumSummaryOnly = makeEnrichedInput({
      finding_id: '3'.repeat(24),
      category: 'correctness',
      severity: 'medium',
      confidence: 0.82,
      inlineEligible: true,
      cwe_id: null,
    });
    const lowSummaryOnly = makeEnrichedInput({
      finding_id: '4'.repeat(24),
      category: 'maintainability',
      severity: 'low',
      confidence: 0.85,
      inlineEligible: true,
      cwe_id: null,
    });
    const downgradedHighSummary = makeEnrichedInput({
      finding_id: '5'.repeat(24),
      severity: 'critical',
      confidence: 0.95,
      inlineEligible: false,
      locationDowngradeReason: 'line_outside_diff_hunk',
    });

    const result = selectFindingsForPublication({
      findings: [
        highInline,
        highWeakSuppressed,
        mediumSummaryOnly,
        lowSummaryOnly,
        downgradedHighSummary,
      ],
      isPartialReview: false,
      abstained: false,
    });

    expect(result.inlineFindings.map((f) => f.finding_id)).toEqual(['1'.repeat(24)]);
    expect(result.summaryOnlyFindings.map((f) => f.finding_id)).toEqual([
      '5'.repeat(24),
      '3'.repeat(24),
      '4'.repeat(24),
    ]);
    expect(result.suppressedFindings).toHaveLength(1);
    expect(result.suppressedFindings[0]?.findingId).toBe('2'.repeat(24));
    expect(result.suppressedFindings[0]?.reason).toBe('below_confidence_threshold');
    expect(result.checkRunConclusion).toBe('neutral');
    expect(result.countsBySeverity.critical).toBe(1);
    expect(result.countsBySeverity.high).toBe(1);
  });

  it('demotes overflow inline findings to summary and caps total summary findings', () => {
    const f1 = makeEnrichedInput({
      finding_id: 'a'.repeat(24),
      severity: 'critical',
      confidence: 0.96,
      line_start: 1,
    });
    const f2 = makeEnrichedInput({
      finding_id: 'b'.repeat(24),
      severity: 'high',
      confidence: 0.92,
      line_start: 2,
    });
    const f3 = makeEnrichedInput({
      finding_id: 'c'.repeat(24),
      severity: 'medium',
      confidence: 0.91,
      line_start: 3,
    });

    const result = selectFindingsForPublication({
      findings: [f3, f1, f2],
      isPartialReview: false,
      abstained: false,
      policy: {
        maxInlineComments: 1,
        maxSummaryFindings: 2,
      },
    });

    expect(result.inlineFindings.map((f) => f.finding_id)).toEqual(['a'.repeat(24)]);
    expect(result.summaryOnlyFindings.map((f) => f.finding_id)).toEqual(['b'.repeat(24)]);
    expect(result.publishedFindings).toHaveLength(2);
    expect(result.suppressedFindings).toHaveLength(1);
    expect(result.suppressedFindings[0]?.findingId).toBe('c'.repeat(24));
    expect(result.suppressedFindings[0]?.reason).toBe('summary_cap_exceeded');
  });

  it('applies security_only profile, enabledCategories, and failOnSeverity conclusion policy', () => {
    const secCritical = makeEnrichedInput({
      finding_id: 's'.repeat(24),
      category: 'security',
      severity: 'critical',
      confidence: 0.95,
    });
    const perfMedium = makeEnrichedInput({
      finding_id: 'p'.repeat(24),
      category: 'performance',
      severity: 'medium',
      confidence: 0.95,
      cwe_id: null,
    });

    const secOnlyResult = selectFindingsForPublication({
      findings: [secCritical, perfMedium],
      isPartialReview: false,
      abstained: false,
      policy: {
        reviewProfile: 'security_only',
        failOnSeverity: 'critical',
      },
    });

    expect(secOnlyResult.publishedFindings.map((f) => f.finding_id)).toEqual(['s'.repeat(24)]);
    expect(secOnlyResult.suppressedFindings[0]?.reason).toBe('category_disabled');
    expect(secOnlyResult.checkRunConclusion).toBe('failure');

    const cleanPartial = selectFindingsForPublication({
      findings: [],
      isPartialReview: true,
      abstained: false,
    });
    expect(cleanPartial.checkRunConclusion).toBe('neutral');

    const cleanSuccess = selectFindingsForPublication({
      findings: [],
      isPartialReview: false,
      abstained: false,
    });
    expect(cleanSuccess.checkRunConclusion).toBe('success');
  });
});
