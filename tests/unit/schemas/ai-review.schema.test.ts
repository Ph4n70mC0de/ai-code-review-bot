import { describe, expect, it } from 'vitest';
import {
  AiReviewOutputSchema,
  OPENAI_REVIEW_OUTPUT_JSON_SCHEMA,
  normalizeAiFindingToCandidate,
  type AiRawFinding,
} from '../../../src/schemas/ai-review.schema.js';

function createValidRawFinding(overrides: Partial<AiRawFinding> = {}): AiRawFinding {
  return {
    category: 'security',
    severity: 'high',
    confidence: 0.91,
    title: 'Potential SQL injection via string interpolation',
    path: 'src/db/users.ts',
    line_start: 14,
    line_end: 16,
    side: 'RIGHT',
    evidence: 'const sql = `SELECT * FROM users WHERE id = ${userId}`;',
    problem: 'User-controlled identifier is interpolated directly into SQL text.',
    impact: 'An attacker can manipulate query structure and access unauthorized rows.',
    recommendation: 'Use parameterized query placeholders instead of template interpolation.',
    code_example: 'await db.query("SELECT * FROM users WHERE id = $1", [userId]);',
    cwe_id: 'CWE-89',
    owasp_reference: 'A03:2021',
    resource_ids: ['sql-injection-prevention'],
    requires_human_confirmation: true,
    ...overrides,
  };
}

describe('AI review schemas', () => {
  it('validates compliant AI review output and rejects invalid states', () => {
    const valid = AiReviewOutputSchema.safeParse({
      schema_version: '1.0',
      summary: 'Identified one high-confidence SQL injection risk in user query.',
      abstained: false,
      abstention_reason: null,
      findings: [createValidRawFinding()],
    });
    expect(valid.success).toBe(true);

    const validAbstain = AiReviewOutputSchema.safeParse({
      schema_version: '1.0',
      summary: 'Insufficient context to confirm whether inputs are validated.',
      abstained: true,
      abstention_reason: 'Middleware sanitization file was outside the diff.',
      findings: [],
    });
    expect(validAbstain.success).toBe(true);

    const abstainWithFindings = AiReviewOutputSchema.safeParse({
      schema_version: '1.0',
      summary: 'Abstained',
      abstained: true,
      abstention_reason: 'Need more files',
      findings: [createValidRawFinding()],
    });
    expect(abstainWithFindings.success).toBe(false);

    const nonAbstainWithReason = AiReviewOutputSchema.safeParse({
      schema_version: '1.0',
      summary: 'Completed',
      abstained: false,
      abstention_reason: 'Should be null when not abstained',
      findings: [],
    });
    expect(nonAbstainWithReason.success).toBe(false);
  });

  it('rejects extra fields, invalid CWE, inverted line ranges, and false human confirmation', () => {
    const extraField = AiReviewOutputSchema.safeParse({
      schema_version: '1.0',
      summary: 'Test',
      abstained: false,
      abstention_reason: null,
      unexpected: 'injected',
      findings: [],
    });
    expect(extraField.success).toBe(false);

    const badCwe = AiReviewOutputSchema.safeParse({
      schema_version: '1.0',
      summary: 'Test',
      abstained: false,
      abstention_reason: null,
      findings: [createValidRawFinding({ cwe_id: 'INVALID-89' })],
    });
    expect(badCwe.success).toBe(false);

    const invertedLines = AiReviewOutputSchema.safeParse({
      schema_version: '1.0',
      summary: 'Test',
      abstained: false,
      abstention_reason: null,
      findings: [createValidRawFinding({ line_start: 20, line_end: 10 })],
    });
    expect(invertedLines.success).toBe(false);

    const falseConfirmation = AiReviewOutputSchema.safeParse({
      schema_version: '1.0',
      summary: 'Test',
      abstained: false,
      abstention_reason: null,
      findings: [
        {
          ...createValidRawFinding(),
          requires_human_confirmation: false,
        },
      ],
    });
    expect(falseConfirmation.success).toBe(false);
  });

  it('normalizes raw AI findings to deterministic CandidateFinding records', () => {
    const raw = createValidRawFinding();
    const first = normalizeAiFindingToCandidate(raw);
    const second = normalizeAiFindingToCandidate(raw);

    expect(first.finding_id).toBe(second.finding_id);
    expect(first.finding_id).toMatch(/^[0-9a-f]{24}$/);
    expect(first.schema_version).toBe('1.0');
    expect(first.source).toEqual(['ai']);
    expect(first.requires_human_confirmation).toBe(true);

    const withoutCwe = normalizeAiFindingToCandidate(
      createValidRawFinding({ cwe_id: null, title: 'Missing null guard on user lookup!' }),
    );
    expect(withoutCwe.finding_id).toMatch(/^[0-9a-f]{24}$/);
    expect(withoutCwe.rule_id).toContain('ai.security.');
  });

  it('defines a strict OpenAI JSON Schema with additionalProperties false everywhere', () => {
    expect(OPENAI_REVIEW_OUTPUT_JSON_SCHEMA.additionalProperties).toBe(false);
    expect(OPENAI_REVIEW_OUTPUT_JSON_SCHEMA.properties.findings.items.additionalProperties).toBe(
      false,
    );
    expect(OPENAI_REVIEW_OUTPUT_JSON_SCHEMA.properties.findings.items.required).toContain(
      'requires_human_confirmation',
    );
  });
});
