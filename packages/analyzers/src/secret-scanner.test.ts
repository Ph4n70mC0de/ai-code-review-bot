import { describe, expect, it } from 'vitest';
import { SecretScanner, SECRET_PATTERNS } from './secret-scanner.js';
import { InMemoryDataSource } from '@acrb/review-domain';
import { createReviewContext } from './test-utils.js';

describe('SecretScanner', () => {
  it('detects AWS access key IDs in added lines', async () => {
    const findings = await scanAddedLines(['const key = AKIAIOSFODNN7EXAMPLE;']);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.ruleId).toBe('SEC-SECRET-001');
    expect(findings[0]?.severity).toBe('critical');
    expect(findings[0]?.evidence).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });

  it('detects GitHub tokens', async () => {
    const findings = await scanAddedLines([
      'const token = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";',
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.ruleId).toBe('SEC-SECRET-003');
  });

  it('detects private key blocks', async () => {
    const findings = await scanAddedLines([
      'const key = `-----BEGIN RSA PRIVATE KEY-----',
      'MIIEpAIBAAKCAQEA...',
      '-----END RSA PRIVATE KEY-----`;',
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.ruleId).toBe('SEC-SECRET-005');
  });

  it('detects database connection strings with passwords', async () => {
    const findings = await scanAddedLines([
      'const url = "postgres://user:secretpass@localhost:5432/db";',
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.ruleId).toBe('SEC-SECRET-006');
  });

  it('does not flag context-only lines (unchanged lines)', async () => {
    const patch = '@@ -1,1 +1,2 @@\n const key = AKIAIOSFODNN7EXAMPLE;\n+new line\n';
    const source = new InMemoryDataSource();
    source.setMetadata(12, {
      number: 12,
      title: 'Test',
      body: null,
      draft: false,
      baseSha: '1'.repeat(40),
      baseRef: 'main',
      headSha: '0f9a4b1e2c3d4e5f60718293a4b5c6d7e8f90a1b',
      headRef: 'f',
    });
    source.setChangedFiles(12, [
      {
        filename: 'src/index.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        changes: 1,
        patch,
      },
    ]);
    const context = await createReviewContext(source, [
      {
        filename: 'src/index.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        changes: 1,
        patch,
      },
    ]);

    const scanner = new SecretScanner();
    const findings = await scanner.analyze(context);
    const secretFindings = findings.filter((f) => f.ruleId === 'SEC-SECRET-001');
    expect(secretFindings).toHaveLength(0);
  });

  it('redacts secret values in evidence', async () => {
    const findings = await scanAddedLines([
      'const t = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";',
    ]);
    expect(findings[0]?.evidence).not.toContain('ghp_123456789');
    expect(findings[0]?.evidence).toContain('[REDACTED]');
  });

  it('produces no findings for clean code', async () => {
    const findings = await scanAddedLines([
      'const x = 42;',
      'function add(a: number): number { return a + 1; }',
    ]);
    expect(findings).toHaveLength(0);
  });

  it('exposes the analyzer name and rule IDs', () => {
    const scanner = new SecretScanner();
    expect(scanner.name).toBe('secret-scanner');
    expect(scanner.ruleIds).toContain('SEC-SECRET-001');
    expect(scanner.ruleIds).toHaveLength(SECRET_PATTERNS.length);
  });
});

async function scanAddedLines(lines: string[]) {
  const scanner = new SecretScanner();
  const source = new InMemoryDataSource();
  const patch = buildPatch(lines);
  const context = await createReviewContext(source, [
    {
      filename: 'src/index.ts',
      status: 'modified',
      additions: lines.length,
      deletions: 0,
      changes: lines.length,
      patch,
    },
  ]);
  return scanner.analyze(context);
}

function buildPatch(lines: string[]): string {
  const hunkLines = lines.map((l) => `+${l}`).join('\n');
  return `@@ -1,1 +1,${lines.length} @@\n context line here\n${hunkLines}\n`;
}
