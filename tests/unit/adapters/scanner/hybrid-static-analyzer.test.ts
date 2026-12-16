import { describe, expect, it, vi } from 'vitest';
import { BuiltInStaticAnalyzer } from '../../../../src/adapters/scanner/builtin-analyzer.js';
import { HybridStaticAnalyzer } from '../../../../src/adapters/scanner/hybrid-static-analyzer.js';
import type { StaticAnalyzer } from '../../../../src/application/review-orchestrator/scanner.port.js';
import type { PreparedReviewFile } from '../../../../src/domain/review/context.types.js';
import { parseUnifiedDiffPatch } from '../../../../src/domain/review/diff-parser.js';
import { createLogger } from '../../../../src/shared/logger.js';

function makeFile(): PreparedReviewFile {
  const patch = '@@ -1,0 +1,1 @@\n+const rows = db.query(`SELECT * FROM users WHERE id = ${id}`);';
  return {
    path: 'src/db.ts',
    status: 'added',
    language: 'typescript',
    additions: 1,
    deletions: 0,
    patch,
    parsedDiff: parseUnifiedDiffPatch(patch),
    surroundingContext: null,
    priorityScore: 50,
    estimatedTokens: 50,
  };
}

describe('HybridStaticAnalyzer', () => {
  const logger = createLogger({ level: 'error', sink: () => undefined });
  const builtIn = new BuiltInStaticAnalyzer({ logger });

  it('deduplicates overlapping built-in and Semgrep findings on the same file, line, and CWE', async () => {
    const mockSemgrep: StaticAnalyzer = {
      scan: vi.fn().mockResolvedValue({
        status: 'completed',
        findings: [
          {
            schema_version: '1.0',
            finding_id: 'semgrep-dup-1',
            rule_id: 'semgrep.ts.sqli',
            category: 'security',
            severity: 'high',
            confidence: 0.95,
            title: 'Semgrep SQL injection',
            path: 'src/db.ts',
            line_start: 1,
            line_end: 1,
            side: 'RIGHT',
            evidence: 'Semgrep detected template literal SQL query.',
            problem: 'SQL injection risk.',
            impact: 'Data compromise.',
            recommendation: 'Use parameterized query.',
            code_example: null,
            cwe_id: 'CWE-89',
            owasp_reference: 'A03:2021',
            resource_ids: ['sql-injection-prevention'],
            source: ['static-analysis'],
            requires_human_confirmation: true,
          },
        ],
        reports: [
          {
            engine: 'semgrep',
            status: 'completed',
            durationMs: 25,
            findingsCount: 1,
          },
        ],
      }),
    };

    const hybrid = new HybridStaticAnalyzer({
      builtInAnalyzer: builtIn,
      semgrepAdapter: mockSemgrep,
      logger,
    });

    const result = await hybrid.scan({
      reviewId: 'review#1',
      correlationId: 'corr-1',
      files: [makeFile()],
    });

    expect(result.status).toBe('completed');
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.confidence).toBe(0.95);
    expect(result.reports).toHaveLength(2);
  });

  it('returns partial status with built-in findings intact when Semgrep is unavailable', async () => {
    const unavailableSemgrep: StaticAnalyzer = {
      scan: vi.fn().mockResolvedValue({
        status: 'unavailable',
        findings: [],
        reports: [
          {
            engine: 'semgrep',
            status: 'unavailable',
            durationMs: 1,
            findingsCount: 0,
            detail: 'Semgrep CLI binary not installed',
          },
        ],
      }),
    };

    const hybrid = new HybridStaticAnalyzer({
      builtInAnalyzer: builtIn,
      semgrepAdapter: unavailableSemgrep,
      logger,
    });

    const result = await hybrid.scan({
      reviewId: 'review#1',
      correlationId: 'corr-1',
      files: [makeFile()],
    });

    expect(result.status).toBe('partial');
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.rule_id).toBe('builtin.ts.sql-interpolation');
    expect(result.reports.map((r) => r.status)).toEqual(['completed', 'unavailable']);
  });
});
