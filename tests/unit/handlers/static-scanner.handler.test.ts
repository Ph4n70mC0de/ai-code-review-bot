import { describe, expect, it } from 'vitest';
import { createStaticScannerHandler } from '../../../src/handlers/static-scanner.handler.js';
import { createLogger } from '../../../src/shared/logger.js';

describe('static-scanner.handler', () => {
  const logger = createLogger({ level: 'error', sink: () => undefined });

  it('reconstructs parsedDiff and runs deterministic analysis on valid scanner payloads', async () => {
    const handler = createStaticScannerHandler({ logger });
    const result = await handler({
      reviewId: 'review#10#20#1#sha#1.0.0',
      correlationId: 'corr-scan-1',
      files: [
        {
          path: 'src/eval.ts',
          status: 'added',
          language: 'typescript',
          additions: 1,
          deletions: 0,
          patch: '@@ -0,0 +1,1 @@\n+export const run = (s: string) => eval(s);',
          surroundingContext: null,
          priorityScore: 90,
          estimatedTokens: 30,
        },
      ],
    });

    expect(result.status).toBe('completed');
    expect(result.findings.length).toBeGreaterThanOrEqual(1);
    expect(result.findings[0]?.cwe_id).toBe('CWE-95');
    expect(result.reports[0]?.engine).toBe('builtin');
  });

  it('returns failed status cleanly on malformed scanner payloads without throwing', async () => {
    const handler = createStaticScannerHandler({ logger });
    const result = await handler({ invalid: true });

    expect(result.status).toBe('failed');
    expect(result.findings).toEqual([]);
    expect(result.reports[0]).toMatchObject({
      engine: 'static-scanner-lambda',
      status: 'failed',
      findingsCount: 0,
    });
  });
});
