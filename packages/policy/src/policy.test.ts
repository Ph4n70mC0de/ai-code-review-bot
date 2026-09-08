import { describe, expect, it } from 'vitest';
import { findingFingerprint, rangesOverlap, applyPolicy, type PolicyOptions } from './policy.js';
import type { Finding } from '@acrb/schemas';
import type { ChangedFile } from '@acrb/review-domain';

function finding(overrides: Partial<Finding>): Finding {
  return {
    ruleId: 'AI-001',
    category: 'security',
    severity: 'high',
    confidence: 0.9,
    filePath: 'src/auth.ts',
    startLine: 42,
    endLine: 42,
    title: 'Potential SQL injection',
    explanation: 'User input reaches a query without parameterization.',
    evidence: 'Line 42: db.query(`SELECT * FROM users WHERE id = ${req.body.id}`)',
    recommendation: 'Use parameterized queries.',
    ...overrides,
  };
}

const defaultOptions: PolicyOptions = {
  severityThreshold: 'medium',
  confidenceThreshold: 0.7,
  maxComments: 12,
  changedOnly: true,
};

const changedFiles: ChangedFile[] = [
  {
    filename: 'src/auth.ts',
    status: 'modified',
    additions: 2,
    deletions: 1,
    changes: 3,
    patch: '@@ -40,3 +40,5 @@\n context\n-old\n+new\n',
  },
];

describe('findingFingerprint', () => {
  it('is deterministic for the same finding', () => {
    const f = finding({});
    expect(findingFingerprint(f)).toBe(findingFingerprint(f));
  });

  it('differs for different line ranges', () => {
    const a = finding({ startLine: 1, endLine: 1 });
    const b = finding({ startLine: 2, endLine: 2 });
    expect(findingFingerprint(a)).not.toBe(findingFingerprint(b));
  });

  it('differs for different files', () => {
    const a = finding({ filePath: 'src/a.ts' });
    const b = finding({ filePath: 'src/b.ts' });
    expect(findingFingerprint(a)).not.toBe(findingFingerprint(b));
  });
});

describe('rangesOverlap', () => {
  it('detects overlapping ranges in the same file', () => {
    expect(
      rangesOverlap(finding({ startLine: 1, endLine: 5 }), finding({ startLine: 3, endLine: 7 })),
    ).toBe(true);
  });

  it('detects adjacent ranges as overlapping', () => {
    expect(
      rangesOverlap(finding({ startLine: 1, endLine: 3 }), finding({ startLine: 3, endLine: 5 })),
    ).toBe(true);
  });

  it('returns false for non-overlapping ranges', () => {
    expect(
      rangesOverlap(finding({ startLine: 1, endLine: 3 }), finding({ startLine: 5, endLine: 7 })),
    ).toBe(false);
  });

  it('returns false for different files', () => {
    expect(
      rangesOverlap(
        finding({ filePath: 'a.ts', startLine: 1, endLine: 3 }),
        finding({ filePath: 'b.ts', startLine: 1, endLine: 3 }),
      ),
    ).toBe(false);
  });
});

describe('applyPolicy', () => {
  it('drops findings below the severity threshold', () => {
    const result = applyPolicy(
      [finding({ severity: 'low' }), finding({ severity: 'high' })],
      defaultOptions,
      changedFiles,
    );
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.severity).toBe('high');
    expect(result.filtered).toBe(1);
  });

  it('drops findings below the confidence threshold', () => {
    const result = applyPolicy(
      [finding({ confidence: 0.5 }), finding({ confidence: 0.9 })],
      defaultOptions,
      changedFiles,
    );
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.confidence).toBe(0.9);
    expect(result.filtered).toBe(1);
  });

  it('drops findings on unchanged files when changedOnly is set', () => {
    const result = applyPolicy(
      [finding({ filePath: 'src/auth.ts' }), finding({ filePath: 'src/other.ts' })],
      defaultOptions,
      changedFiles,
    );
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.filePath).toBe('src/auth.ts');
    expect(result.filtered).toBe(1);
  });

  it('drops findings in ignored paths', () => {
    const result = applyPolicy(
      [finding({ filePath: 'docs/guide.md' }), finding({ filePath: 'src/auth.ts' })],
      defaultOptions,
      changedFiles,
      ['docs/**'],
    );
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.filePath).toBe('src/auth.ts');
    expect(result.filtered).toBe(1);
  });

  it('assigns fingerprints and deduplicates', () => {
    const dup = finding({ ruleId: 'SEC-001' });
    const result = applyPolicy([dup, { ...dup }], defaultOptions, changedFiles);
    expect(result.findings).toHaveLength(1);
    expect(result.deduplicated).toBe(1);
    expect(result.findings[0]?.fingerprint).toBe(findingFingerprint(dup));
  });

  it('merges overlapping findings keeping the higher confidence', () => {
    const high = finding({ ruleId: 'SEC-HIGH', confidence: 0.9, startLine: 1, endLine: 5 });
    const low = finding({ ruleId: 'SEC-LOW', confidence: 0.75, startLine: 3, endLine: 7 });

    const result = applyPolicy([low, high], defaultOptions, changedFiles);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.confidence).toBe(0.9);
  });

  it('caps findings at maxComments', () => {
    const findings: Finding[] = [];
    for (let i = 0; i < 20; i++) {
      findings.push(finding({ ruleId: `AI-${i}`, startLine: i + 1, endLine: i + 1 }));
    }

    const result = applyPolicy(findings, { ...defaultOptions, maxComments: 5 }, changedFiles);
    expect(result.findings).toHaveLength(5);
    expect(result.truncated).toBe(15);
  });

  it('sorts findings by severity descending then confidence', () => {
    const result = applyPolicy(
      [
        finding({ severity: 'low', confidence: 0.9, startLine: 1, endLine: 1 }),
        finding({ severity: 'high', confidence: 0.5, startLine: 2, endLine: 2 }),
        finding({ severity: 'high', confidence: 0.8, startLine: 3, endLine: 3 }),
      ],
      { ...defaultOptions, confidenceThreshold: 0.4 },
      changedFiles,
    );

    expect(result.findings[0]?.severity).toBe('high');
    expect(result.findings[0]?.confidence).toBe(0.8);
    expect(result.findings[1]?.severity).toBe('high');
    expect(result.findings[1]?.confidence).toBe(0.5);
  });

  it('returns empty when all findings are filtered', () => {
    const result = applyPolicy(
      [finding({ severity: 'info', confidence: 0.1 })],
      defaultOptions,
      changedFiles,
    );
    expect(result.findings).toHaveLength(0);
    expect(result.filtered).toBe(1);
  });

  it('respects changedOnly when set to false', () => {
    const result = applyPolicy(
      [finding({ filePath: 'src/other.ts' })],
      { ...defaultOptions, changedOnly: false },
      changedFiles,
    );
    expect(result.findings).toHaveLength(1);
    expect(result.filtered).toBe(0);
  });
});
