import type { CandidateFinding } from '../../domain/finding/types.js';
import type { PreparedReviewFile } from '../../domain/review/context.types.js';

export type ScannerStatus = 'completed' | 'partial' | 'unavailable' | 'failed';

export interface ScannerExecutionReport {
  readonly engine: 'builtin' | 'semgrep' | 'static-scanner-lambda' | 'isolated-lambda-scanner';
  readonly status: ScannerStatus;
  readonly durationMs: number;
  readonly findingsCount: number;
  readonly detail?: string | undefined;
}

export interface StaticAnalysisInput {
  readonly reviewId: string;
  readonly correlationId: string;
  readonly files: readonly PreparedReviewFile[];
}

export interface StaticAnalysisResult {
  readonly status: ScannerStatus;
  readonly findings: readonly CandidateFinding[];
  readonly reports: readonly ScannerExecutionReport[];
}

export interface StaticAnalyzer {
  readonly scan: (input: StaticAnalysisInput) => Promise<StaticAnalysisResult>;
}
