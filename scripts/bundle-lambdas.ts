import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import * as esbuild from 'esbuild';

export interface LambdaEntrySpec {
  readonly name: string;
  readonly entryPoint: string;
  readonly outFile: string;
}

export const LAMBDA_ENTRIES: readonly LambdaEntrySpec[] = Object.freeze([
  {
    name: 'webhook',
    entryPoint: 'src/handlers/webhook.handler.ts',
    outFile: 'dist/lambda/webhook/index.mjs',
  },
  {
    name: 'outbox-dispatcher',
    entryPoint: 'src/handlers/outbox-dispatcher.handler.ts',
    outFile: 'dist/lambda/outbox-dispatcher/index.mjs',
  },
  {
    name: 'outbox-reconciler',
    entryPoint: 'src/handlers/outbox-reconciler.handler.ts',
    outFile: 'dist/lambda/outbox-reconciler/index.mjs',
  },
  {
    name: 'review-worker',
    entryPoint: 'src/handlers/review-worker.handler.ts',
    outFile: 'dist/lambda/review-worker/index.mjs',
  },
  {
    name: 'uninstall-cleanup',
    entryPoint: 'src/handlers/uninstall-cleanup.handler.ts',
    outFile: 'dist/lambda/uninstall-cleanup/index.mjs',
  },
  {
    name: 'static-scanner',
    entryPoint: 'src/handlers/static-scanner.handler.ts',
    outFile: 'dist/lambda/static-scanner/index.mjs',
  },
]);

const ESM_REQUIRE_BANNER =
  "import { createRequire as __createRequire } from 'node:module'; const require = __createRequire(import.meta.url);";

/**
 * Bundles all AWS Lambda handler entrypoints into self-contained Node.js 22 ESM `.mjs` files
 * so CDK assets include runtime dependencies and execute cleanly on cold start.
 */
export async function bundleAllLambdas(rootDir: string = process.cwd()): Promise<string[]> {
  const outputs: string[] = [];

  for (const entry of LAMBDA_ENTRIES) {
    const absEntry = path.resolve(rootDir, entry.entryPoint);
    const absOut = path.resolve(rootDir, entry.outFile);
    await mkdir(path.dirname(absOut), { recursive: true });

    await esbuild.build({
      entryPoints: [absEntry],
      outfile: absOut,
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'esm',
      sourcemap: false,
      minify: true,
      banner: {
        js: ESM_REQUIRE_BANNER,
      },
      logLevel: 'silent',
    });

    // Package pinned local Semgrep rules directly alongside both review-worker and static-scanner bundles.
    if (entry.name === 'review-worker' || entry.name === 'static-scanner') {
      const rulesSrc = path.resolve(rootDir, 'resources', 'semgrep', 'rules.yml');
      const rulesDest = path.resolve(path.dirname(absOut), 'resources', 'semgrep', 'rules.yml');
      await mkdir(path.dirname(rulesDest), { recursive: true });
      await copyFile(rulesSrc, rulesDest);
    }

    outputs.push(absOut);
  }

  return outputs;
}

const isCliEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isCliEntrypoint) {
  bundleAllLambdas()
    .then((outputs) => {
      process.stdout.write(
        `${JSON.stringify({ bundled: outputs.length, outputs: outputs.map((p) => path.relative(process.cwd(), p).replace(/\\/g, '/')) }, null, 2)}\n`,
      );
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `Lambda bundling failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exit(1);
    });
}
