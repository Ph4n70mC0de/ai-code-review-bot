import { describe, expect, it } from 'vitest';
import { deduplicateValidatedFindings } from '../../../src/domain/finding/deduplicator.js';
import type { ValidatedFinding } from '../../../src/domain/finding/validator.js';

function makeValidated(overrides: Partial<ValidatedFinding> = {}): ValidatedFinding {
  return {
    schema_version: '1.0',
    finding_id: '111111111111111111111111',
    rule_id: 'builtin.ts.sql-interpolation',
    category: 'security',
    severity: 'high',
    confidence: 0.9,
    title: 'Static SQL injection title',
    path: 'src/db/users.ts',
    line_start: 11,
    line_end: 11,
    side: 'RIGHT',
    evidence: 'Added line 11: db.query(`SELECT * FROM users WHERE id = ${id}`)',
    problem: 'Static problem description.',
    impact: 'Static impact description.',
    recommendation: 'Use parameterized queries.',
    code_example: null,
    cwe_id: 'CWE-89',
    owasp_reference: 'A03:2021',
    resource_ids: ['sql-injection-prevention'],
    source: ['static-analysis'],
    requires_human_confirmation: true,
    inlineEligible: true,
    language: 'typescript',
    ...overrides,
  };
}

describe('deduplicateValidatedFindings', () => {
  it('merges overlapping static-analysis and AI findings while preserving deterministic rule_id, highest confidence/severity, and unioned sources', () => {
    const staticFinding = makeValidated();
    const aiFinding = makeValidated({
      finding_id: '222222222222222222222222',
      rule_id: 'CWE-89',
      severity: 'critical',
      confidence: 0.95,
      title: 'Contextual SQL injection in user lookup',
      line_start: 11,
      line_end: 12,
      problem: 'Untrusted HTTP route param id reaches template literal SQL query without binding.',
      impact: 'Allows full table exfiltration.',
      recommendation: 'Pass $1 placeholder and [id] parameter tuple to db.query().',
      code_example: 'await db.query("SELECT * FROM users WHERE id = $1", [id]);',
      resource_ids: ['input-validation-cheat-sheet'],
      source: ['ai'],
      inlineEligible: false,
      locationDowngradeReason: 'line_outside_diff_hunk',
    });

    const result = deduplicateValidatedFindings([staticFinding, aiFinding]);

    expect(result.mergedDuplicatesCount).toBe(1);
    expect(result.findings).toHaveLength(1);

    const merged = result.findings[0];
    expect(merged?.source).toEqual(['ai', 'static-analysis']);
    expect(merged?.rule_id).toBe('builtin.ts.sql-interpolation');
    expect(merged?.severity).toBe('critical');
    expect(merged?.confidence).toBe(0.95);
    expect(merged?.inlineEligible).toBe(true);
    expect(merged?.line_start).toBe(11);
    expect(merged?.line_end).toBe(11);
    expect(merged?.code_example).toContain('SELECT * FROM users WHERE id = $1');
    expect(merged?.resource_ids).toEqual([
      'sql-injection-prevention',
      'input-validation-cheat-sheet',
    ]);
  });

  it('keeps distinct findings on distant lines or different categories separate', () => {
    const first = makeValidated({ line_start: 11, line_end: 11, category: 'security' });
    const distant = makeValidated({
      finding_id: '333333333333333333333333',
      line_start: 45,
      line_end: 45,
      category: 'security',
    });
    const differentCategory = makeValidated({
      finding_id: '444444444444444444444444',
      line_start: 11,
      line_end: 11,
      category: 'reliability',
      cwe_id: null,
      source: ['ai'],
    });

    const result = deduplicateValidatedFindings([first, distant, differentCategory]);

    expect(result.mergedDuplicatesCount).toBe(0);
    expect(result.findings).toHaveLength(3);
  });

  it('keeps distinct overlapping non-security findings with null cwe_id separate and recognizes local.* rule IDs', () => {
    const nullCheck = makeValidated({
      finding_id: '555555555555555555555555',
      rule_id: 'ai.correctness.1',
      category: 'correctness',
      cwe_id: null,
      title: 'Missing null check on user object',
      line_start: 10,
      line_end: 30,
      source: ['ai'],
    });
    const offByOne = makeValidated({
      finding_id: '666666666666666666666666',
      rule_id: 'ai.correctness.2',
      category: 'correctness',
      cwe_id: null,
      title: 'Off-by-one error in loop condition',
      line_start: 15,
      line_end: 20,
      source: ['ai'],
    });

    const distinctResult = deduplicateValidatedFindings([nullCheck, offByOne]);
    expect(distinctResult.mergedDuplicatesCount).toBe(0);
    expect(distinctResult.findings).toHaveLength(2);

    const localStatic = makeValidated({
      rule_id: 'local.py.unsafe-deserialization',
      cwe_id: 'CWE-502',
      source: ['static-analysis'],
    });
    const aiMatch = makeValidated({
      finding_id: '777777777777777777777777',
      rule_id: 'CWE-502',
      cwe_id: 'CWE-502',
      source: ['ai'],
    });
    const mergedLocal = deduplicateValidatedFindings([aiMatch, localStatic]);
    expect(mergedLocal.mergedDuplicatesCount).toBe(1);
    expect(mergedLocal.findings[0]?.rule_id).toBe('local.py.unsafe-deserialization');
  });
});
