import { InvokeCommand } from '@aws-sdk/client-lambda';
import { describe, expect, it, vi } from 'vitest';
import { LambdaStaticAnalyzer } from '../../../../src/adapters/scanner/lambda-static-analyzer.js';
import { parseUnifiedDiffPatch } from '../../../../src/domain/review/diff-parser.js';
import { createLogger } from '../../../../src/shared/logger.js';

describe('LambdaStaticAnalyzer', () => {
  const logger = createLogger({ level: 'error', sink: () => undefined });
  const sampleFile = {
    path: 'src/eval.ts',
    status: 'added' as const,
    language: 'typescript' as const,
    additions: 1,
    deletions: 0,
    patch: '@@ -0,0 +1,1 @@\n+export const run = (s: string) => eval(s);',
    parsedDiff: parseUnifiedDiffPatch(
      '@@ -0,0 +1,1 @@\n+export const run = (s: string) => eval(s);',
    ),
    surroundingContext: null,
    priorityScore: 90,
    estimatedTokens: 30,
  };

  it('invokes the isolated scanner Lambda without parsedDiff Sets and returns validated findings', async () => {
    const validFinding = {
      schema_version: '1.0',
      finding_id: 'a'.repeat(24),
      rule_id: 'builtin.ts.dynamic-code-eval',
      category: 'security',
      severity: 'high',
      confidence: 0.92,
      title: 'Avoid eval()',
      path: 'src/eval.ts',
      line_start: 1,
      line_end: 1,
      side: 'RIGHT',
      evidence: 'eval(s)',
      problem: 'Dynamic evaluation',
      impact: 'Code execution',
      recommendation: 'Remove eval()',
      code_example: null,
      cwe_id: 'CWE-95',
      owasp_reference: 'A03:2021',
      resource_ids: ['code-injection-prevention'],
      source: ['static-analysis'],
      requires_human_confirmation: true,
    };

    const send = vi.fn().mockResolvedValue({
      Payload: Buffer.from(
        JSON.stringify({
          status: 'completed',
          findings: [validFinding],
          reports: [{ engine: 'builtin', status: 'completed', durationMs: 4, findingsCount: 1 }],
        }),
        'utf8',
      ),
    });

    const analyzer = new LambdaStaticAnalyzer({
      lambdaClient: { send },
      functionName: 'StaticScannerFunction-dev',
      logger,
    });

    const result = await analyzer.scan({
      reviewId: 'review#1',
      correlationId: 'corr-1',
      files: [sampleFile],
    });

    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(InvokeCommand);
    const cmd = send.mock.calls[0]?.[0] as InvokeCommand;
    const sentPayload = JSON.parse(
      Buffer.from(cmd.input.Payload as Uint8Array).toString('utf8'),
    ) as {
      files: Array<Record<string, unknown>>;
    };
    expect(sentPayload.files[0]?.['parsedDiff']).toBeUndefined();
    expect(result.status).toBe('completed');
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.cwe_id).toBe('CWE-95');
  });

  it('returns failed status cleanly on FunctionError, malformed JSON, or invocation exception', async () => {
    const fnErrorAnalyzer = new LambdaStaticAnalyzer({
      lambdaClient: {
        send: vi.fn().mockResolvedValue({
          FunctionError: 'Unhandled',
          Payload: Buffer.from('{"errorMessage":"boom"}', 'utf8'),
        }),
      },
      functionName: 'StaticScannerFunction-dev',
      logger,
    });
    const fnErrorRes = await fnErrorAnalyzer.scan({
      reviewId: 'review#2',
      correlationId: 'corr-2',
      files: [sampleFile],
    });
    expect(fnErrorRes.status).toBe('failed');
    expect(fnErrorRes.reports[0]?.engine).toBe('isolated-lambda-scanner');

    const throwingAnalyzer = new LambdaStaticAnalyzer({
      lambdaClient: { send: vi.fn().mockRejectedValue(new Error('network timeout')) },
      functionName: 'StaticScannerFunction-dev',
      logger,
    });
    const throwRes = await throwingAnalyzer.scan({
      reviewId: 'review#3',
      correlationId: 'corr-3',
      files: [sampleFile],
    });
    expect(throwRes.status).toBe('failed');
    expect(throwRes.findings).toEqual([]);
  });
});
