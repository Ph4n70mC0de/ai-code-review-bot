import { z } from 'zod';
import { BuiltInStaticAnalyzer } from '../adapters/scanner/builtin-analyzer.js';
import { HybridStaticAnalyzer } from '../adapters/scanner/hybrid-static-analyzer.js';
import { SemgrepAdapter } from '../adapters/scanner/semgrep.adapter.js';
import type {
  StaticAnalysisResult,
  StaticAnalyzer,
} from '../application/review-orchestrator/scanner.port.js';
import type { PreparedReviewFile } from '../domain/review/context.types.js';
import { parseUnifiedDiffPatch } from '../domain/review/diff-parser.js';
import { loadBaseConfig } from '../shared/config.js';
import { createLogger, type Logger } from '../shared/logger.js';

export const SerializedScannerFileSchema = z.object({
  path: z.string().min(1),
  previousPath: z.string().optional(),
  status: z.enum(['added', 'modified', 'removed', 'renamed', 'copied', 'changed', 'unchanged']),
  language: z.enum(['typescript', 'javascript', 'python']),
  additions: z.number().int().min(0),
  deletions: z.number().int().min(0),
  patch: z.string(),
  surroundingContext: z.string().nullable(),
  rawContent: z.string().optional(),
  priorityScore: z.number(),
  estimatedTokens: z.number().min(0),
});

export const StaticScannerLambdaEventSchema = z.object({
  reviewId: z.string().min(1),
  correlationId: z.string().min(1),
  files: z.array(SerializedScannerFileSchema),
});

export type StaticScannerLambdaEvent = z.infer<typeof StaticScannerLambdaEventSchema>;

export interface StaticScannerHandlerDeps {
  readonly analyzer?: StaticAnalyzer | undefined;
  readonly logger?: Logger | undefined;
}

function buildDefaultAnalyzer(logger: Logger): StaticAnalyzer {
  const builtInAnalyzer = new BuiltInStaticAnalyzer({ logger });
  const semgrepAdapter =
    process.env['ENABLE_SEMGREP'] === 'true' ? new SemgrepAdapter({ logger }) : undefined;

  return new HybridStaticAnalyzer({
    builtInAnalyzer,
    ...(semgrepAdapter !== undefined ? { semgrepAdapter } : {}),
    logger,
  });
}

/**
 * Creates a credential-free static scanner handler that reconstructs `parsedDiff`
 * locally and delegates to HybridStaticAnalyzer (built-in rules + optional Semgrep).
 */
export function createStaticScannerHandler(
  deps: StaticScannerHandlerDeps = {},
): (event: unknown) => Promise<StaticAnalysisResult> {
  const logger = deps.logger ?? createLogger({ baseContext: { component: 'static-scanner' } });
  const analyzer = deps.analyzer ?? buildDefaultAnalyzer(logger);

  return async (event: unknown): Promise<StaticAnalysisResult> => {
    const parsed = StaticScannerLambdaEventSchema.safeParse(event);
    if (!parsed.success) {
      logger.warn('Rejected invalid static scanner Lambda payload');
      return {
        status: 'failed',
        findings: [],
        reports: [
          {
            engine: 'static-scanner-lambda',
            status: 'failed',
            durationMs: 0,
            findingsCount: 0,
            detail: 'Invalid scanner payload',
          },
        ],
      };
    }

    const files: PreparedReviewFile[] = parsed.data.files.map((file) => ({
      path: file.path,
      ...(file.previousPath !== undefined ? { previousPath: file.previousPath } : {}),
      status: file.status,
      language: file.language,
      additions: file.additions,
      deletions: file.deletions,
      patch: file.patch,
      parsedDiff: parseUnifiedDiffPatch(file.patch),
      surroundingContext: file.surroundingContext,
      ...(file.rawContent !== undefined ? { rawContent: file.rawContent } : {}),
      priorityScore: file.priorityScore,
      estimatedTokens: file.estimatedTokens,
    }));

    return analyzer.scan({
      reviewId: parsed.data.reviewId,
      correlationId: parsed.data.correlationId,
      files,
    });
  };
}

let cachedDefaultHandler: ((event: unknown) => Promise<StaticAnalysisResult>) | null = null;

function getDefaultHandler(): (event: unknown) => Promise<StaticAnalysisResult> {
  if (cachedDefaultHandler) {
    return cachedDefaultHandler;
  }
  const baseConfig = loadBaseConfig();
  const logger = createLogger({
    level: baseConfig.logLevel,
    baseContext: { component: 'static-scanner', app_env: baseConfig.appEnv },
  });
  cachedDefaultHandler = createStaticScannerHandler({ logger });
  return cachedDefaultHandler;
}

/**
 * AWS Lambda entrypoint for isolated, credential-free deterministic static analysis.
 */
export async function handler(event: unknown): Promise<StaticAnalysisResult> {
  return getDefaultHandler()(event);
}
