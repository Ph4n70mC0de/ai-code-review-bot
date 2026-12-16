import { describe, expect, it } from 'vitest';
import { buildStableFindingId } from '../../../src/domain/finding/types.js';
import { CandidateFindingSchema } from '../../../src/schemas/finding.schema.js';

describe('CandidateFinding schema and stable finding ID', () => {
  it('generates deterministic stable IDs that vary by path, line, and rule', () => {
    const id1 = buildStableFindingId({
      ruleId: 'builtin.ts.eval',
      path: 'src/a.ts',
      lineStart: 12,
      category: 'security',
    });
    const id2 = buildStableFindingId({
      ruleId: 'builtin.ts.eval',
      path: 'src/a.ts',
      lineStart: 12,
      category: 'security',
    });
    const idDiffLine = buildStableFindingId({
      ruleId: 'builtin.ts.eval',
      path: 'src/a.ts',
      lineStart: 13,
      category: 'security',
    });
    const idDiffRule = buildStableFindingId({
      ruleId: 'builtin.ts.xss',
      path: 'src/a.ts',
      lineStart: 12,
      category: 'security',
    });

    expect(id1).toBe(id2);
    expect(id1).toMatch(/^[a-f0-9]{24}$/);
    expect(id1).not.toBe(idDiffLine);
    expect(id1).not.toBe(idDiffRule);
  });

  it('validates canonical CandidateFinding payloads and rejects invalid ones', () => {
    const valid = {
      schema_version: '1.0',
      finding_id: '0123456789abcdef01234567',
      rule_id: 'builtin.ts.sql-injection',
      category: 'security',
      severity: 'high',
      confidence: 0.9,
      title: 'Potential SQL injection via template interpolation',
      path: 'src/db.ts',
      line_start: 10,
      line_end: 12,
      side: 'RIGHT',
      evidence: 'Added query call interpolates a dynamic expression.',
      problem: 'Unsanitized string interpolation in SQL query can alter query logic.',
      impact: 'Unauthorized data read or modification.',
      recommendation: 'Use parameterized query placeholders.',
      code_example: null,
      cwe_id: 'CWE-89',
      owasp_reference: 'A03:2021',
      resource_ids: ['sql-injection-prevention'],
      source: ['static-analysis'],
      requires_human_confirmation: true,
    };

    expect(CandidateFindingSchema.safeParse(valid).success).toBe(true);

    // Invalid confidence > 1
    expect(CandidateFindingSchema.safeParse({ ...valid, confidence: 1.5 }).success).toBe(false);
    // Invalid line_end < line_start
    expect(
      CandidateFindingSchema.safeParse({ ...valid, line_start: 20, line_end: 10 }).success,
    ).toBe(false);
    // Invalid cwe_id
    expect(CandidateFindingSchema.safeParse({ ...valid, cwe_id: 'SQLI' }).success).toBe(false);
    // requires_human_confirmation must be true
    expect(
      CandidateFindingSchema.safeParse({ ...valid, requires_human_confirmation: false }).success,
    ).toBe(false);
  });
});
