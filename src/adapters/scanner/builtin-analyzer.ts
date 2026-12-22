import type {
  StaticAnalysisInput,
  StaticAnalysisResult,
  StaticAnalyzer,
} from '../../application/review-orchestrator/scanner.port.js';
import { type CandidateFinding, buildStableFindingId } from '../../domain/finding/types.js';
import { CandidateFindingSchema } from '../../schemas/finding.schema.js';
import type { Logger } from '../../shared/logger.js';
import {
  BUILTIN_RULES,
  BUILTIN_RULES_VERSION,
  isCommentOnlyLine,
  redactCodeSnippet,
} from './builtin-rules.js';

export interface BuiltInStaticAnalyzerOptions {
  readonly logger: Logger;
}

/**
 * Always-enabled deterministic static analyzer executing native rules over changed diff lines
 * without invoking external binaries or executing contributor code.
 */
export class BuiltInStaticAnalyzer implements StaticAnalyzer {
  private readonly logger: Logger;

  constructor(options: BuiltInStaticAnalyzerOptions) {
    this.logger = options.logger;
  }

  async scan(input: StaticAnalysisInput): Promise<StaticAnalysisResult> {
    const startMs = Date.now();
    const findings: CandidateFinding[] = [];

    for (const file of input.files) {
      const applicableRules = BUILTIN_RULES.filter((rule) =>
        rule.languages.includes(file.language),
      );
      if (applicableRules.length === 0) {
        continue;
      }

      for (const hunk of file.parsedDiff.hunks) {
        for (const diffLine of hunk.lines) {
          if (diffLine.type !== 'add' || diffLine.newLineNumber === null) {
            continue;
          }
          const commentOnly = isCommentOnlyLine(diffLine.content, file.language);

          for (const rule of applicableRules) {
            if (commentOnly && !rule.scanComments) {
              continue;
            }
            if (!rule.pattern.test(diffLine.content)) {
              continue;
            }
            if (rule.falsePositiveGuard && rule.falsePositiveGuard(diffLine.content)) {
              continue;
            }

            const sanitizedSnippet = redactCodeSnippet(diffLine.content.trim());
            const evidence = rule.redactEvidenceLine
              ? `Added line ${String(diffLine.newLineNumber)} matches credential pattern: ${sanitizedSnippet}`
              : `Added line ${String(diffLine.newLineNumber)}: ${sanitizedSnippet}`;

            const candidate: CandidateFinding = {
              schema_version: '1.0',
              finding_id: buildStableFindingId({
                ruleId: rule.id,
                path: file.path,
                lineStart: diffLine.newLineNumber,
                category: rule.category,
              }),
              rule_id: rule.id,
              category: rule.category,
              severity: rule.severity,
              confidence: rule.confidence,
              title: rule.title,
              path: file.path,
              line_start: diffLine.newLineNumber,
              line_end: diffLine.newLineNumber,
              side: 'RIGHT',
              evidence: evidence.slice(0, 1000),
              problem: rule.problem,
              impact: rule.impact,
              recommendation: rule.recommendation,
              code_example: null,
              cwe_id: rule.cweId,
              owasp_reference: rule.owaspReference,
              resource_ids: rule.resourceIds,
              source: ['static-analysis'],
              requires_human_confirmation: true,
            };

            const validated = CandidateFindingSchema.safeParse(candidate);
            if (validated.success) {
              findings.push(validated.data);
            }
          }
        }
      }
    }

    const durationMs = Date.now() - startMs;
    this.logger.info('Built-in deterministic scan completed', {
      correlation_id: input.correlationId,
      review_id: input.reviewId,
      rules_version: BUILTIN_RULES_VERSION,
      files_scanned: input.files.length,
      findings_count: findings.length,
      duration_ms: durationMs,
    });

    return Promise.resolve({
      status: 'completed',
      findings,
      reports: [
        {
          engine: 'builtin',
          status: 'completed',
          durationMs,
          findingsCount: findings.length,
        },
      ],
    });
  }
}
