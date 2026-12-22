import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { bundleAllLambdas, LAMBDA_ENTRIES } from '../../../scripts/bundle-lambdas.js';

describe('bundleAllLambdas', () => {
  it('bundles all 5 Lambda entrypoints as self-contained ESM modules exporting handler()', async () => {
    const outputs = await bundleAllLambdas();
    expect(outputs).toHaveLength(LAMBDA_ENTRIES.length);

    for (const outPath of outputs) {
      const mod = (await import(pathToFileURL(outPath).href)) as { handler?: unknown };
      expect(typeof mod.handler).toBe('function');
    }
  }, 30_000);
});
