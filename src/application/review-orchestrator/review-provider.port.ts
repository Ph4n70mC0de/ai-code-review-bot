import type { CandidateFinding } from '../../domain/finding/types.js';

export interface ReviewUsageMetrics {
  readonly provider: string;
  readonly model: string;
  readonly promptVersion: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly estimatedCostUsd: number;
  readonly durationMs: number;
  readonly repairAttempts: number;
  readonly modelCalls?: number | undefined;
}

export interface ReviewAnalysisInput {
  readonly reviewId: string;
  readonly correlationId: string;
  readonly promptVersion: string;
  readonly systemPrompt: string;
  readonly userPrompt: string;
  readonly maxOutputTokens: number;
  readonly timeoutMs?: number | undefined;
}

export interface ReviewAnalysisResult {
  readonly summary: string;
  readonly abstained: boolean;
  readonly abstentionReason: string | null;
  readonly findings: readonly CandidateFinding[];
  readonly usage: ReviewUsageMetrics;
  readonly refusalReason?: string | undefined;
}

export interface ReviewProvider {
  readonly providerName: string;
  readonly analyze: (input: ReviewAnalysisInput) => Promise<ReviewAnalysisResult>;
}
