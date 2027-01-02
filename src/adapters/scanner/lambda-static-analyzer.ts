import { InvokeCommand } from '@aws-sdk/client-lambda';
import { z } from 'zod';
import type {
  StaticAnalysisInput,
  StaticAnalysisResult,
  StaticAnalyzer,
} from '../../application/review-orchestrator/scanner.port.js';
import { CandidateFindingSchema } from '../../schemas/finding.schema.js';
import type { Logger } from '../../shared/logger.js';

export interface LambdaClientLike {
  send(command: object): Promise<unknown>;
}

export interface LambdaStaticAnalyzerOptions {
  readonly lambdaClient: LambdaClientLike;
  readonly functionName: string;
  readonly logger: Logger;
}

const ScannerExecutionReportSchema = z.object({
  engine: z.enum(['builtin', 'semgrep', 'static-scanner-lambda', 'isolated-lambda-scanner']),
  status: z.enum(['completed', 'partial', 'unavailable', 'failed']),
  durationMs: z.number().min(0),
  findingsCount: z.number().int().min(0),
  detail: z.string().optional(),
});

const StaticAnalysisResultSchema = z.object({
  status: z.enum(['completed', 'partial', 'unavailable', 'failed']),
  findings: z.array(CandidateFindingSchema),
  reports: z.array(ScannerExecutionReportSchema),
});

interface InvokeResponseLike {
  readonly FunctionError?: string | undefined;
  readonly Payload?: Uint8Array | Buffer | string | undefined;
}

function decodePayload(payload: Uint8Array | Buffer | string | undefined): string | null {
  if (payload === undefined) {
    return null;
  }
  if (typeof payload === 'string') {
    return payload;
  }
  return Buffer.from(payload).toString('utf8');
}

function failedResult(durationMs: number, detail: string): StaticAnalysisResult {
  return {
    status: 'failed',
    findings: [],
    reports: [
      {
        engine: 'isolated-lambda-scanner',
        status: 'failed',
        durationMs,
        findingsCount: 0,
        detail,
      },
    ],
  };
}

/**
 * Invokes an isolated, credential-free StaticScannerFunction Lambda so deterministic
 * static analysis never shares a process or IAM role with GitHub/OpenAI credentials.
 */
export class LambdaStaticAnalyzer implements StaticAnalyzer {
  private readonly lambdaClient: LambdaClientLike;
  private readonly functionName: string;
  private readonly logger: Logger;

  constructor(options: LambdaStaticAnalyzerOptions) {
    this.lambdaClient = options.lambdaClient;
    this.functionName = options.functionName;
    this.logger = options.logger;
  }

  async scan(input: StaticAnalysisInput): Promise<StaticAnalysisResult> {
    const startMs = Date.now();
    if (input.files.length === 0) {
      return {
        status: 'completed',
        findings: [],
        reports: [
          {
            engine: 'isolated-lambda-scanner',
            status: 'completed',
            durationMs: 0,
            findingsCount: 0,
          },
        ],
      };
    }

    const serializedPayload = {
      reviewId: input.reviewId,
      correlationId: input.correlationId,
      files: input.files.map((file) => ({
        path: file.path,
        ...(file.previousPath !== undefined ? { previousPath: file.previousPath } : {}),
        status: file.status,
        language: file.language,
        additions: file.additions,
        deletions: file.deletions,
        patch: file.patch,
        surroundingContext: file.surroundingContext,
        ...(file.rawContent !== undefined ? { rawContent: file.rawContent } : {}),
        priorityScore: file.priorityScore,
        estimatedTokens: file.estimatedTokens,
      })),
    };

    try {
      const response = (await this.lambdaClient.send(
        new InvokeCommand({
          FunctionName: this.functionName,
          InvocationType: 'RequestResponse',
          Payload: Buffer.from(JSON.stringify(serializedPayload), 'utf8'),
        }),
      )) as InvokeResponseLike;

      const durationMs = Math.max(0, Date.now() - startMs);
      if (response.FunctionError) {
        this.logger.warn('Isolated static scanner Lambda returned FunctionError', {
          correlation_id: input.correlationId,
          review_id: input.reviewId,
          function_error: response.FunctionError,
        });
        return failedResult(durationMs, `Scanner Lambda error: ${response.FunctionError}`);
      }

      const rawText = decodePayload(response.Payload);
      if (!rawText) {
        return failedResult(durationMs, 'Scanner Lambda returned an empty payload');
      }

      const parsedJson = JSON.parse(rawText) as unknown;
      const validated = StaticAnalysisResultSchema.safeParse(parsedJson);
      if (!validated.success) {
        this.logger.warn('Isolated static scanner Lambda output failed schema validation', {
          correlation_id: input.correlationId,
          review_id: input.reviewId,
        });
        return failedResult(durationMs, 'Scanner Lambda output failed schema validation');
      }

      return validated.data;
    } catch (error) {
      const durationMs = Math.max(0, Date.now() - startMs);
      this.logger.warn('Failed to invoke isolated static scanner Lambda', {
        correlation_id: input.correlationId,
        review_id: input.reviewId,
        error,
      });
      return failedResult(
        durationMs,
        error instanceof Error ? error.message : 'Scanner Lambda invocation failed',
      );
    }
  }
}
