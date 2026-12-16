import { createHash } from 'node:crypto';
import type { DiffSide } from '../review/diff-parser.js';

export type FindingCategory =
  | 'correctness'
  | 'security'
  | 'performance'
  | 'reliability'
  | 'maintainability'
  | 'testing'
  | 'api_design';

export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low' | 'informational';

export type FindingSource = 'ai' | 'static-analysis';

export interface CandidateFinding {
  readonly schema_version: '1.0';
  readonly finding_id: string;
  readonly rule_id?: string | undefined;
  readonly category: FindingCategory;
  readonly severity: FindingSeverity;
  readonly confidence: number;
  readonly title: string;
  readonly path: string;
  readonly line_start: number;
  readonly line_end: number;
  readonly side: DiffSide;
  readonly evidence: string;
  readonly problem: string;
  readonly impact: string;
  readonly recommendation: string;
  readonly code_example: string | null;
  readonly cwe_id: string | null;
  readonly owasp_reference: string | null;
  readonly resource_ids: readonly string[];
  readonly source: readonly FindingSource[];
  readonly requires_human_confirmation: true;
}

export interface StableFindingIdInput {
  readonly ruleId: string;
  readonly path: string;
  readonly lineStart: number;
  readonly category: FindingCategory;
}

/**
 * Generates a deterministic 24-character hex finding ID without embedding any source secret material.
 */
export function buildStableFindingId(input: StableFindingIdInput): string {
  const normalizedPath = input.path.replace(/\\/g, '/');
  const raw = `${input.ruleId}|${normalizedPath}|${String(input.lineStart)}|${input.category}`;
  return createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 24);
}
