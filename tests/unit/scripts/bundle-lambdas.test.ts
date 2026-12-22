import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { bundleAllLambdas, LAMBDA_ENTRIES } from '../../../scripts/bundle-lambdas.js';

describe('bundleAllLambdas', () => {
  it('bundles all 5 Lambda entrypoints as self-contained ESM modules exporting handler() and copies Semgrep rules', async () => {
    const outputs = await bundleAllLambdas();
    expect(outputs).toHaveLength(LAMBDA_ENTRIES.length);

    for (const outPath of outputs) {
      const mod = (await import(pathToFileURL(outPath).href)) as {
        handler?: (event: unknown) => Promise<{ statusCode?: number; body?: string }>;
      };
      expect(typeof mod.handler).toBe('function');

      if (outPath.endsWith(path.join('webhook', 'index.mjs')) && mod.handler) {
        const res = await mod.handler({
          rawPath: '/health',
          requestContext: { http: { method: 'GET', path: '/health' } },
          headers: {},
          isBase64Encoded: false,
        });
        expect(res.statusCode).toBe(200);
        expect(res.body).toContain('"status":"ok"');
      }
    }

    expect(
      existsSync(
        path.resolve(process.cwd(), 'dist/lambda/review-worker/resources/semgrep/rules.yml'),
      ),
    ).toBe(true);
  }, 30_000);
});
