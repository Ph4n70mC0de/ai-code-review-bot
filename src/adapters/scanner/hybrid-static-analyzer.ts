import type {
  ScannerExecutionReport,
  ScannerStatus,
  StaticAnalysisInput,
  StaticAnalysisResult,
  StaticAnalyzer,
} from '../../application/review-orchestrator/scanner.port.js';
import type { CandidateFinding } from '../../domain/finding/types.js';
import type { Logger } from '../../shared/logger.js';

export interface HybridStaticAnalyzerOptions {
  readonly builtInAnalyzer: StaticAnalyzer;
  readonly semgrepAdapter?: StaticAnalyzer | undefined;
  readonly logger: Logger;
}

function deduplicationKey(finding: CandidateFinding): string {
  return `${finding.path}#${String(finding.line_start)}#${finding.cwe_id ?? finding.category}`;
}

function deduplicateFindings(findings: readonly CandidateFinding[]): CandidateFinding[] {
  const byKey = new Map<string, CandidateFinding>();

  for (const finding of findings) {
    const key = deduplicationKey(finding);
    const existing = byKey.get(key);
    if (!existing) {
      byKey.set(key, finding);
      continue;
    }

    if (finding.confidence > existing.confidence) {
      byKey.set(key, finding);
    }
  }

  return [...byKey.values()];
}

function computeAggregateStatus(reports: readonly ScannerExecutionReport[]): ScannerStatus {
  const anyCompleted = reports.some((r) => r.status === 'completed');
  const anyDegraded = reports.some(
    (r) => r.status === 'unavailable' || r.status === 'failed' || r.status === 'partial',
  );

  if (anyCompleted && !anyDegraded) {
    return 'completed';
  }
  if (anyCompleted && anyDegraded) {
    return 'partial';
  }
  return 'failed';
}

/**
 * Combines always-enabled BuiltInStaticAnalyzer with optional SemgrepAdapter,
 * deduplicating overlapping signals and reporting partial coverage transparently.
 */
export class HybridStaticAnalyzer implements StaticAnalyzer {
  private readonly builtInAnalyzer: StaticAnalyzer;
  private readonly semgrepAdapter: StaticAnalyzer | undefined;
  private readonly logger: Logger;

  constructor(options: HybridStaticAnalyzerOptions) {
    this.builtInAnalyzer = options.builtInAnalyzer;
    this.semgrepAdapter = options.semgrepAdapter;
    this.logger = options.logger;
  }

  async scan(input: StaticAnalysisInput): Promise<StaticAnalysisResult> {
    const builtInResult = await this.builtInAnalyzer.scan(input);
    const combinedFindings = [...builtInResult.findings];
    const reports: ScannerExecutionReport[] = [...builtInResult.reports];

    if (this.semgrepAdapter) {
      const semgrepResult = await this.semgrepAdapter.scan(input);
      combinedFindings.push(...semgrepResult.findings);
      reports.push(...semgrepResult.reports);
    }

    const deduplicated = deduplicateFindings(combinedFindings);
    const status = computeAggregateStatus(reports);

    this.logger.info('Hybrid static analysis completed', {
      correlation_id: input.correlationId,
      review_id: input.reviewId,
      status,
      findings_count: deduplicated.length,
      engines: reports.map((r) => `${r.engine}:${r.status}`),
    });

    return {
      status,
      findings: deduplicated,
      reports,
    };
  }
}
