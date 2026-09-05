import { describe, expect, it } from 'vitest';
import { FindingSchema } from './finding.js';

const validFinding = {
  ruleId: 'SEC-INPUT-001',
  category: 'security',
  severity: 'high',
  confidence: 0.94,
  filePath: 'src/auth/session.ts',
  startLine: 81,
  endLine: 88,
  title: 'User input reaches SQL query construction',
  explanation: 'The value from the request body is interpolated into a query without binding.',
  evidence: 'db.query(`SELECT * FROM users WHERE id = ${req.body.id}`)',
  recommendation: 'Use a parameterized query or the query builder binding API.',
};

describe('FindingSchema', () => {
  it('accepts a valid finding', () => {
    expect(FindingSchema.parse(validFinding)).toMatchObject({ ruleId: 'SEC-INPUT-001' });
  });

  it('rejects confidence outside 0..1', () => {
    const result = FindingSchema.safeParse({ ...validFinding, confidence: 1.5 });
    expect(result.success).toBe(false);
  });

  it('rejects endLine before startLine', () => {
    const result = FindingSchema.safeParse({ ...validFinding, startLine: 10, endLine: 5 });
    expect(result.success).toBe(false);
  });

  it('rejects unknown categories', () => {
    const result = FindingSchema.safeParse({ ...validFinding, category: 'style' });
    expect(result.success).toBe(false);
  });

  it('rejects unknown severities', () => {
    const result = FindingSchema.safeParse({ ...validFinding, severity: 'blocker' });
    expect(result.success).toBe(false);
  });

  it('rejects absolute file paths', () => {
    const result = FindingSchema.safeParse({ ...validFinding, filePath: '/etc/passwd' });
    expect(result.success).toBe(false);
  });

  it('rejects path traversal in file paths', () => {
    const result = FindingSchema.safeParse({ ...validFinding, filePath: '../secrets.env' });
    expect(result.success).toBe(false);
  });

  it('rejects findings without evidence', () => {
    const result = FindingSchema.safeParse({ ...validFinding, evidence: '' });
    expect(result.success).toBe(false);
  });
});
