import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  SemgrepAdapter,
  buildIsolatedScannerEnv,
} from '../../../../src/adapters/scanner/semgrep.adapter.js';
import type { PreparedReviewFile } from '../../../../src/domain/review/context.types.js';
import { parseUnifiedDiffPatch } from '../../../../src/domain/review/diff-parser.js';
import { createLogger } from '../../../../src/shared/logger.js';

function loadSemgrepFixture(): string {
  const fullPath = path.resolve(
    import.meta.dirname,
    '..',
    '..',
    '..',
    'fixtures',
    'scanner',
    'semgrep-output.fixture.json',
  );
  return readFileSync(fullPath, 'utf8');
}

function makeQueryFile(): PreparedReviewFile {
  const patch = [
    '@@ -11,4 +11,5 @@ export function findUser(id: string) {',
    '   const db = getDb();',
    '+  const res = db.query(`SELECT * FROM users WHERE id = ${id}`);',
    '+  // line 13',
    "+  const tok = 'ghp_1234567890abcdef1234567890abcdef';",
    '   return res;',
  ].join('\n');

  return {
    path: 'src/auth/query.ts',
    status: 'modified',
    language: 'typescript',
    additions: 3,
    deletions: 0,
    patch,
    parsedDiff: parseUnifiedDiffPatch(patch),
    surroundingContext: 'const db = getDb();',
    priorityScore: 60,
    estimatedTokens: 120,
  };
}

describe('SemgrepAdapter', () => {
  const logger = createLogger({ level: 'error', sink: () => undefined });

  it('strips sensitive environment variables in buildIsolatedScannerEnv', () => {
    const isolated = buildIsolatedScannerEnv({
      PATH: '/usr/bin',
      HOME: '/tmp',
      OPENAI_API_KEY: 'sk-secret',
      GITHUB_TOKEN: 'ghp_secret',
      AWS_ACCESS_KEY_ID: 'AKIASECRET',
      AWS_SECRET_ACCESS_KEY: 'secret-key',
      AWS_SESSION_TOKEN: 'session-token',
    });

    expect(isolated['PATH']).toBe('/usr/bin');
    expect(isolated['OPENAI_API_KEY']).toBeUndefined();
    expect(isolated['GITHUB_TOKEN']).toBeUndefined();
    expect(isolated['AWS_ACCESS_KEY_ID']).toBeUndefined();
    expect(isolated['AWS_SECRET_ACCESS_KEY']).toBeUndefined();
    expect(isolated['AWS_SESSION_TOKEN']).toBeUndefined();
  });

  it('normalizes fixture findings on changed lines, drops unchanged lines, and redacts secrets', async () => {
    const fixtureJson = loadSemgrepFixture();
    const runner = vi.fn().mockResolvedValue({
      exitCode: 0,
      stdout: fixtureJson,
      stderr: '',
    });

    const adapter = new SemgrepAdapter({ logger, runner });
    const result = await adapter.scan({
      reviewId: 'review#1',
      correlationId: 'corr-1',
      files: [makeQueryFile()],
    });

    expect(result.status).toBe('completed');
    // Line 3 is outside changedRightLines (12, 13, 14), so only 2 findings remain
    expect(result.findings).toHaveLength(2);
    expect(result.findings[0]?.cwe_id).toBe('CWE-89');
    expect(result.findings[0]?.line_start).toBe(12);
    expect(result.findings[1]?.line_start).toBe(14);

    // Secret in fixture must be redacted
    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain('ghp_1234567890abcdef1234567890abcdef');
  });

  it('reports unavailable cleanly when Semgrep binary is missing (ENOENT)', async () => {
    const enoent = Object.assign(new Error('spawn semgrep ENOENT'), { code: 'ENOENT' });
    const adapter = new SemgrepAdapter({
      logger,
      runner: vi.fn().mockRejectedValue(enoent),
    });

    const result = await adapter.scan({
      reviewId: 'review#1',
      correlationId: 'corr-1',
      files: [makeQueryFile()],
    });

    expect(result.status).toBe('unavailable');
    expect(result.findings).toEqual([]);
    expect(result.reports[0]).toMatchObject({
      engine: 'semgrep',
      status: 'unavailable',
    });
  });

  it('reports failed when Semgrep exits with an unexpected error', async () => {
    const adapter = new SemgrepAdapter({
      logger,
      runner: vi.fn().mockResolvedValue({
        exitCode: 2,
        stdout: '',
        stderr: 'fatal rule error',
      }),
    });

    const result = await adapter.scan({
      reviewId: 'review#1',
      correlationId: 'corr-1',
      files: [makeQueryFile()],
    });

    expect(result.status).toBe('failed');
    expect(result.reports[0]?.status).toBe('failed');
  });
});
