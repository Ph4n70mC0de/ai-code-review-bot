import { describe, expect, it } from 'vitest';
import { DangerousApiAnalyzer, DANGEROUS_PATTERNS } from './api-patterns.js';
import { InMemoryDataSource } from '@acrb/review-domain';
import { createReviewContext } from './test-utils.js';

describe('DangerousApiAnalyzer', () => {
  it('detects eval usage', async () => {
    const findings = await scanAddedLines(['const result = eval("1 + 2");']);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.ruleId).toBe('SEC-API-001');
    expect(findings[0]?.category).toBe('security');
  });

  it('detects child_process exec with literal string', async () => {
    const findings = await scanAddedLines(['const out = execSync("ls -la");']);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.ruleId).toBe('SEC-API-002');
  });

  it('detects innerHTML assignment', async () => {
    const findings = await scanAddedLines(['element.innerHTML = userInput;']);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.ruleId).toBe('SEC-API-003');
  });

  it('detects dangerouslySetInnerHTML', async () => {
    const findings = await scanAddedLines([
      'return <div dangerouslySetInnerHTML={{ __html: content }} />;',
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.ruleId).toBe('SEC-API-004');
  });

  it('detects SQL string concatenation', async () => {
    const findings = await scanAddedLines([
      'db.query(`SELECT * FROM users WHERE id = ${req.body.id}`);',
    ]);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.ruleId).toBe('SEC-API-005');
  });

  it('detects document.write', async () => {
    const findings = await scanAddedLines(['document.write("<p>" + userInput + "</p>");']);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.ruleId).toBe('SEC-API-006');
  });

  it('produces no findings for safe code', async () => {
    const findings = await scanAddedLines([
      'const result = JSON.parse(data);',
      'const element = document.createElement("div");',
      'element.textContent = sanitizedInput;',
    ]);
    expect(findings).toHaveLength(0);
  });

  it('can detect multiple patterns in one scan', async () => {
    const findings = await scanAddedLines([
      'const x = eval(userInput);',
      'element.innerHTML = content;',
    ]);
    expect(findings).toHaveLength(2);
    expect(findings.map((f) => f.ruleId)).toContain('SEC-API-001');
    expect(findings.map((f) => f.ruleId)).toContain('SEC-API-003');
  });

  it('exposes the analyzer name and rule IDs', () => {
    const analyzer = new DangerousApiAnalyzer();
    expect(analyzer.name).toBe('dangerous-api-analyzer');
    expect(analyzer.ruleIds).toContain('SEC-API-001');
    expect(analyzer.ruleIds).toHaveLength(DANGEROUS_PATTERNS.length);
  });
});

async function scanAddedLines(lines: string[]) {
  const analyzer = new DangerousApiAnalyzer();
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
  return analyzer.analyze(context);
}

function buildPatch(lines: string[]): string {
  const hunkLines = lines.map((l) => `+${l}`).join('\n');
  return `@@ -1,1 +1,${lines.length} @@\n context line here\n${hunkLines}\n`;
}
