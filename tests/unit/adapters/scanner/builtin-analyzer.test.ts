import { describe, expect, it } from 'vitest';
import { BuiltInStaticAnalyzer } from '../../../../src/adapters/scanner/builtin-analyzer.js';
import type { PreparedReviewFile } from '../../../../src/domain/review/context.types.js';
import { parseUnifiedDiffPatch } from '../../../../src/domain/review/diff-parser.js';
import type { SupportedLanguage } from '../../../../src/shared/config.js';
import { createLogger } from '../../../../src/shared/logger.js';

function makePreparedFile(
  filePath: string,
  language: SupportedLanguage,
  addedLines: string[],
): PreparedReviewFile {
  const patchBody = addedLines.map((line) => `+${line}`).join('\n');
  const patch = `@@ -0,0 +1,${String(addedLines.length)} @@\n${patchBody}`;
  return {
    path: filePath,
    status: 'added',
    language,
    additions: addedLines.length,
    deletions: 0,
    patch,
    parsedDiff: parseUnifiedDiffPatch(patch),
    surroundingContext: null,
    priorityScore: 50,
    estimatedTokens: 100,
  };
}

describe('BuiltInStaticAnalyzer deterministic rules', () => {
  const analyzer = new BuiltInStaticAnalyzer({
    logger: createLogger({ level: 'error', sink: () => undefined }),
  });

  it('detects TypeScript/JavaScript true positives and ignores safe code or comments', async () => {
    const vulnerableFile = makePreparedFile('src/vuln.ts', 'typescript', [
      'const out = eval(userInput);',
      'const cmd = exec(`ls ${userDir}`);',
      'el.innerHTML = userHtml;',
      'const rows = db.query(`SELECT * FROM users WHERE id = ${reqId}`);',
    ]);

    const safeFile = makePreparedFile('src/safe.ts', 'javascript', [
      '// eval(userInput) should not trigger in a comment',
      "execFile('git', ['status']);",
      'el.textContent = userText;',
      "db.query('SELECT * FROM users WHERE id = $1', [reqId]);",
      "db.query('SELECT * FROM users WHERE id = $1', [offset + 1]);",
      "const queue = 'task-queue-processor-v1';",
      "const pkg = 'flask-sqlalchemy-session';",
    ]);

    const result = await analyzer.scan({
      reviewId: 'review#1',
      correlationId: 'corr-1',
      files: [vulnerableFile, safeFile],
    });

    expect(result.status).toBe('completed');
    const ruleIds = result.findings.map((f) => f.rule_id);
    expect(ruleIds).toContain('builtin.ts.dynamic-code-eval');
    expect(ruleIds).toContain('builtin.ts.unsafe-child-process');
    expect(ruleIds).toContain('builtin.ts.dom-xss-sink');
    expect(ruleIds).toContain('builtin.ts.sql-interpolation');
    expect(result.findings.every((f) => f.path === 'src/vuln.ts')).toBe(true);
  });

  it('detects Python true positives and ignores safe alternatives or comments', async () => {
    const vulnerablePy = makePreparedFile('app/vuln.py', 'python', [
      'res = eval(payload)',
      'obj = pickle.loads(raw_bytes)',
      'data = yaml.load(raw_yaml)',
      'cursor.execute(f"SELECT * FROM accounts WHERE id = {account_id}")',
      'subprocess.run(cmd, shell=True)',
    ]);

    const safePy = makePreparedFile('app/safe.py', 'python', [
      '# pickle.loads(raw_bytes) in comment',
      'data = yaml.safe_load(raw_yaml)',
      'cursor.execute("SELECT * FROM accounts WHERE id = %s", (account_id,))',
      'subprocess.run(["ls", "-la"], shell=False)',
    ]);

    const result = await analyzer.scan({
      reviewId: 'review#2',
      correlationId: 'corr-2',
      files: [vulnerablePy, safePy],
    });

    expect(result.status).toBe('completed');
    const ruleIds = result.findings.map((f) => f.rule_id);
    expect(ruleIds).toContain('builtin.py.dynamic-code-eval');
    expect(ruleIds).toContain('builtin.py.unsafe-deserialization');
    expect(ruleIds).toContain('builtin.py.sql-interpolation');
    expect(ruleIds).toContain('builtin.py.unsafe-subprocess');
    expect(result.findings.every((f) => f.path === 'app/vuln.py')).toBe(true);
  });

  it('detects hardcoded secrets while redacting secret values completely from findings', async () => {
    const ghSecret = 'ghp_1234567890abcdef1234567890abcdef';
    const openAiSecret = 'sk-proj-1234567890abcdef1234567890';
    const awsKey = 'AKIA1234567890ABCDEF';

    const secretFile = makePreparedFile('src/config.ts', 'typescript', [
      `const gh = "${ghSecret}";`,
      `const oa = "${openAiSecret}";`,
      `const aws = "${awsKey}";`,
      'const pem = "-----BEGIN RSA PRIVATE KEY-----";',
    ]);

    const result = await analyzer.scan({
      reviewId: 'review#3',
      correlationId: 'corr-3',
      files: [secretFile],
    });

    expect(result.findings.length).toBe(4);
    expect(result.findings.every((f) => f.rule_id === 'builtin.shared.hardcoded-secret')).toBe(
      true,
    );

    const serialized = JSON.stringify(result);
    expect(serialized).not.toContain(ghSecret);
    expect(serialized).not.toContain(openAiSecret);
    expect(serialized).not.toContain(awsKey);
    expect(serialized).not.toContain('BEGIN RSA PRIVATE KEY');
    expect(serialized).toContain('[REDACTED]');
  });
});
