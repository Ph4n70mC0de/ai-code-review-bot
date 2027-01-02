import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { bundleAllLambdas, LAMBDA_ENTRIES } from '../../../scripts/bundle-lambdas.js';

describe('bundleAllLambdas', () => {
  it('bundles all 6 Lambda entrypoints as self-contained ESM modules exporting handler() and copies Semgrep rules', async () => {
    const outputs = await bundleAllLambdas();
    expect(outputs).toHaveLength(LAMBDA_ENTRIES.length);

    for (const outPath of outputs) {
      const mod = (await import(pathToFileURL(outPath).href)) as {
        handler?: (event: unknown) => Promise<{ statusCode?: number; body?: string }>;
      };
      expect(typeof mod.handler).toBe('function');

      if (outPath.endsWith(path.join('webhook', 'index.mjs')) && mod.handler) {
        const prevTable = process.env['TABLE_NAME'];
        const prevSecret = process.env['GITHUB_WEBHOOK_SECRET_ARN'];
        process.env['TABLE_NAME'] = 'test-bundle-table';
        process.env['GITHUB_WEBHOOK_SECRET_ARN'] =
          'arn:aws:secretsmanager:us-east-1:123456789012:secret:test-webhook';
        try {
          const res = await mod.handler({
            rawPath: '/health',
            requestContext: { http: { method: 'GET', path: '/health' } },
            headers: {},
            isBase64Encoded: false,
          });
          expect(res.statusCode).toBe(200);
          expect(res.body).toContain('"status":"ok"');
        } finally {
          if (prevTable === undefined) {
            delete process.env['TABLE_NAME'];
          } else {
            process.env['TABLE_NAME'] = prevTable;
          }
          if (prevSecret === undefined) {
            delete process.env['GITHUB_WEBHOOK_SECRET_ARN'];
          } else {
            process.env['GITHUB_WEBHOOK_SECRET_ARN'] = prevSecret;
          }
        }
      }
    }

    expect(
      existsSync(
        path.resolve(process.cwd(), 'dist/lambda/review-worker/resources/semgrep/rules.yml'),
      ),
    ).toBe(true);
    expect(
      existsSync(
        path.resolve(process.cwd(), 'dist/lambda/static-scanner/resources/semgrep/rules.yml'),
      ),
    ).toBe(true);
  }, 30_000);
});
