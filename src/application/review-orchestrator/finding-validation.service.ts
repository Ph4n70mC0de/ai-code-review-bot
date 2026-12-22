import { deduplicateValidatedFindings } from '../../domain/finding/deduplicator.js';
import {
  type RejectedFindingRecord,
  validateCandidateFindings,
} from '../../domain/finding/validator.js';
import {
  type PublicationPolicyConfig,
  type PublicationSelectionResult,
  selectFindingsForPublication,
} from '../../domain/policies/publication-policy.js';
import type { PreparedPullRequestContext } from '../../domain/review/context.types.js';
import type { LearningResource } from '../../schemas/learning-resource.schema.js';
import type { Logger } from '../../shared/logger.js';
import type { MetricsEmitter } from '../../shared/metrics.js';
import type { LearningResourceCatalogue } from './resource-catalogue.port.js';

const DEFAULT_MAX_RESOURCES_PER_FINDING = 2;

export interface FindingValidationServiceOptions {
  readonly resourceCatalogue: LearningResourceCatalogue;
  readonly defaultPolicy?: PublicationPolicyConfig | undefined;
  readonly maxResourcesPerFinding?: number | undefined;
  readonly logger?: Logger | undefined;
  readonly metrics?: MetricsEmitter | undefined;
}

export interface ValidateAndSelectInput {
  readonly reviewId: string;
  readonly correlationId: string;
  readonly context: PreparedPullRequestContext;
  readonly candidateFindings: readonly unknown[];
  readonly isPartialReview: boolean;
  readonly abstained: boolean;
  readonly policy?: PublicationPolicyConfig | undefined;
}

export interface ValidateAndSelectResult extends PublicationSelectionResult {
  readonly rejectedFindings: readonly RejectedFindingRecord[];
  readonly mergedDuplicatesCount: number;
  readonly catalogueVersion: string;
  readonly totalInputCandidates: number;
}

/**
 * Validates candidate findings, deduplicates static/AI overlaps, attaches curated
 * learning resources, and applies publication selection thresholds and caps.
 */
export class FindingValidationService {
  private readonly resourceCatalogue: LearningResourceCatalogue;
  private readonly defaultPolicy: PublicationPolicyConfig | undefined;
  private readonly maxResourcesPerFinding: number;
  private readonly logger: Logger | undefined;
  private readonly metrics: MetricsEmitter | undefined;

  constructor(options: FindingValidationServiceOptions) {
    this.resourceCatalogue = options.resourceCatalogue;
    this.defaultPolicy = options.defaultPolicy;
    this.maxResourcesPerFinding =
      options.maxResourcesPerFinding ?? DEFAULT_MAX_RESOURCES_PER_FINDING;
    this.logger = options.logger;
    this.metrics = options.metrics;
  }

  async validateAndSelect(input: ValidateAndSelectInput): Promise<ValidateAndSelectResult> {
    const validation = validateCandidateFindings(input.candidateFindings, input.context);
    const deduplicated = deduplicateValidatedFindings(validation.validFindings);

    const enriched = await Promise.all(
      deduplicated.findings.map(async (finding) => {
        const resources: readonly LearningResource[] = await this.resourceCatalogue.findForFinding({
          finding,
          language: finding.language,
          maxResources: this.maxResourcesPerFinding,
        });

        return {
          ...finding,
          resource_ids: resources.map((r) => r.id),
          resources,
        };
      }),
    );

    const selection = selectFindingsForPublication({
      findings: enriched,
      isPartialReview: input.isPartialReview,
      abstained: input.abstained,
      policy: input.policy ?? this.defaultPolicy,
    });

    this.metrics?.emit([
      { name: 'FindingsPublished', value: selection.publishedFindings.length, unit: 'Count' },
      { name: 'FindingsInline', value: selection.inlineFindings.length, unit: 'Count' },
      { name: 'FindingsSuppressed', value: selection.suppressedFindings.length, unit: 'Count' },
    ]);

    this.logger?.info('Finding validation and publication selection completed', {
      review_id: input.reviewId,
      correlation_id: input.correlationId,
      input_candidates: input.candidateFindings.length,
      rejected_candidates: validation.rejectedFindings.length,
      merged_duplicates: deduplicated.mergedDuplicatesCount,
      published_findings: selection.publishedFindings.length,
      inline_findings: selection.inlineFindings.length,
      summary_only_findings: selection.summaryOnlyFindings.length,
      suppressed_findings: selection.suppressedFindings.length,
      counts_by_severity: selection.countsBySeverity,
      counts_by_category: selection.countsByCategory,
      check_run_conclusion: selection.checkRunConclusion,
      catalogue_version: this.resourceCatalogue.catalogueVersion,
    });

    return {
      ...selection,
      rejectedFindings: validation.rejectedFindings,
      mergedDuplicatesCount: deduplicated.mergedDuplicatesCount,
      catalogueVersion: this.resourceCatalogue.catalogueVersion,
      totalInputCandidates: input.candidateFindings.length,
    };
  }
}
