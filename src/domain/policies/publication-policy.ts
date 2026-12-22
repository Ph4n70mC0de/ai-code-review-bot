import type { LearningResource } from '../../schemas/learning-resource.schema.js';
import type { FindingCategory, FindingSeverity } from '../finding/types.js';
import type { ValidatedFinding } from '../finding/validator.js';

export type ReviewProfile = 'balanced' | 'strict' | 'security_only';
export type CheckRunConclusionPolicy = 'none' | 'critical' | 'high';

export interface PublicationPolicyConfig {
  readonly reviewProfile?: ReviewProfile | undefined;
  readonly enabledCategories?: readonly FindingCategory[] | undefined;
  readonly maxInlineComments?: number | undefined;
  readonly maxSummaryFindings?: number | undefined;
  readonly allowLowSeverityInline?: boolean | undefined;
  readonly failOnSeverity?: CheckRunConclusionPolicy | undefined;
}

export interface EnrichedFinding extends ValidatedFinding {
  readonly resources: readonly LearningResource[];
  readonly placement: 'inline' | 'summary';
}

export interface SuppressedFindingRecord {
  readonly findingId: string;
  readonly path: string;
  readonly severity: FindingSeverity;
  readonly confidence: number;
  readonly reason: 'category_disabled' | 'below_confidence_threshold' | 'summary_cap_exceeded';
}

export interface PublicationSelectionResult {
  readonly inlineFindings: readonly EnrichedFinding[];
  readonly summaryOnlyFindings: readonly EnrichedFinding[];
  readonly publishedFindings: readonly EnrichedFinding[];
  readonly suppressedFindings: readonly SuppressedFindingRecord[];
  readonly checkRunConclusion: 'success' | 'neutral' | 'failure';
  readonly countsBySeverity: Readonly<Record<FindingSeverity, number>>;
  readonly countsByCategory: Readonly<Record<FindingCategory, number>>;
}

const DEFAULT_MAX_INLINE_COMMENTS = 10;
const DEFAULT_MAX_SUMMARY_FINDINGS = 25;

const ALL_CATEGORIES: readonly FindingCategory[] = [
  'correctness',
  'security',
  'performance',
  'reliability',
  'maintainability',
  'testing',
  'api_design',
];

const SEVERITY_WEIGHT: Readonly<Record<FindingSeverity, number>> = {
  critical: 5,
  high: 4,
  medium: 3,
  low: 2,
  informational: 1,
};

interface EvaluatedPlacement {
  readonly finding: ValidatedFinding & { readonly resources: readonly LearningResource[] };
  readonly wantsInline: boolean;
}

function classifyByConfidence(
  finding: ValidatedFinding & { readonly resources: readonly LearningResource[] },
  reviewProfile: ReviewProfile,
  allowLowSeverityInline: boolean,
): { eligible: true; wantsInline: boolean } | { eligible: false } {
  const { severity, confidence, inlineEligible } = finding;

  if (severity === 'critical' || severity === 'high') {
    if (confidence < 0.85) {
      return { eligible: false };
    }
    return { eligible: true, wantsInline: inlineEligible };
  }

  if (severity === 'medium') {
    const inlineMin = reviewProfile === 'strict' ? 0.85 : 0.9;
    const summaryMin = reviewProfile === 'strict' ? 0.7 : 0.75;
    if (confidence < summaryMin) {
      return { eligible: false };
    }
    return {
      eligible: true,
      wantsInline: inlineEligible && confidence >= inlineMin,
    };
  }

  if (severity === 'informational') {
    const infoMin = reviewProfile === 'strict' ? 0.75 : 0.8;
    if (confidence < infoMin) {
      return { eligible: false };
    }
    return {
      eligible: true,
      wantsInline: false,
    };
  }

  const lowSummaryMin = reviewProfile === 'strict' ? 0.75 : 0.8;
  if (confidence < lowSummaryMin) {
    return { eligible: false };
  }

  return {
    eligible: true,
    wantsInline: allowLowSeverityInline && inlineEligible,
  };
}

function compareFindingsPriority(a: ValidatedFinding, b: ValidatedFinding): number {
  const sevDiff = SEVERITY_WEIGHT[b.severity] - SEVERITY_WEIGHT[a.severity];
  if (sevDiff !== 0) {
    return sevDiff;
  }

  const corrDiff = b.source.length - a.source.length;
  if (corrDiff !== 0) {
    return corrDiff;
  }

  const confDiff = b.confidence - a.confidence;
  if (confDiff !== 0) {
    return confDiff;
  }

  const pathDiff = a.path.localeCompare(b.path);
  if (pathDiff !== 0) {
    return pathDiff;
  }

  const lineDiff = a.line_start - b.line_start;
  if (lineDiff !== 0) {
    return lineDiff;
  }

  return a.finding_id.localeCompare(b.finding_id);
}

function resolveCheckRunConclusion(params: {
  published: readonly EnrichedFinding[];
  failOnSeverity: CheckRunConclusionPolicy;
  isPartialReview: boolean;
  abstained: boolean;
}): 'success' | 'neutral' | 'failure' {
  const hasCritical = params.published.some((f) => f.severity === 'critical');
  const hasHighOrCritical = hasCritical || params.published.some((f) => f.severity === 'high');

  if (params.failOnSeverity === 'critical' && hasCritical) {
    return 'failure';
  }
  if (params.failOnSeverity === 'high' && hasHighOrCritical) {
    return 'failure';
  }
  if (hasHighOrCritical || params.isPartialReview || params.abstained) {
    return 'neutral';
  }
  return 'success';
}

/**
 * Selects validated and enriched findings for inline comments and Check Run summaries
 * according to confidence thresholds, repository profile overrides, and comment caps.
 */
export function selectFindingsForPublication(input: {
  readonly findings: readonly (ValidatedFinding & {
    readonly resources: readonly LearningResource[];
  })[];
  readonly isPartialReview: boolean;
  readonly abstained: boolean;
  readonly policy?: PublicationPolicyConfig | undefined;
}): PublicationSelectionResult {
  const policy = input.policy ?? {};
  const reviewProfile: ReviewProfile = policy.reviewProfile ?? 'balanced';
  const maxInlineComments = Math.max(0, policy.maxInlineComments ?? DEFAULT_MAX_INLINE_COMMENTS);
  const maxSummaryFindings = Math.max(0, policy.maxSummaryFindings ?? DEFAULT_MAX_SUMMARY_FINDINGS);
  const allowLowSeverityInline = policy.allowLowSeverityInline ?? false;
  const failOnSeverity: CheckRunConclusionPolicy = policy.failOnSeverity ?? 'none';

  const baseCategories = policy.enabledCategories ?? ALL_CATEGORIES;
  const enabledCategorySet = new Set<FindingCategory>(
    reviewProfile === 'security_only'
      ? baseCategories.filter((c) => c === 'security')
      : baseCategories,
  );

  const eligiblePool: EvaluatedPlacement[] = [];
  const suppressedFindings: SuppressedFindingRecord[] = [];

  for (const finding of input.findings) {
    if (!enabledCategorySet.has(finding.category)) {
      suppressedFindings.push({
        findingId: finding.finding_id,
        path: finding.path,
        severity: finding.severity,
        confidence: finding.confidence,
        reason: 'category_disabled',
      });
      continue;
    }

    const decision = classifyByConfidence(finding, reviewProfile, allowLowSeverityInline);
    if (!decision.eligible) {
      suppressedFindings.push({
        findingId: finding.finding_id,
        path: finding.path,
        severity: finding.severity,
        confidence: finding.confidence,
        reason: 'below_confidence_threshold',
      });
      continue;
    }

    eligiblePool.push({
      finding,
      wantsInline: decision.wantsInline,
    });
  }

  eligiblePool.sort((a, b) => compareFindingsPriority(a.finding, b.finding));

  const keptPool = eligiblePool.slice(0, maxSummaryFindings);
  const cappedPool = eligiblePool.slice(maxSummaryFindings);

  for (const item of cappedPool) {
    suppressedFindings.push({
      findingId: item.finding.finding_id,
      path: item.finding.path,
      severity: item.finding.severity,
      confidence: item.finding.confidence,
      reason: 'summary_cap_exceeded',
    });
  }

  const inlineFindings: EnrichedFinding[] = [];
  const summaryOnlyFindings: EnrichedFinding[] = [];
  const publishedFindings: EnrichedFinding[] = [];

  for (const item of keptPool) {
    if (item.wantsInline && inlineFindings.length < maxInlineComments) {
      const enriched: EnrichedFinding = {
        ...item.finding,
        placement: 'inline',
      };
      inlineFindings.push(enriched);
      publishedFindings.push(enriched);
    } else {
      const enriched: EnrichedFinding = {
        ...item.finding,
        placement: 'summary',
      };
      summaryOnlyFindings.push(enriched);
      publishedFindings.push(enriched);
    }
  }

  const countsBySeverity: Record<FindingSeverity, number> = {
    critical: 0,
    high: 0,
    medium: 0,
    low: 0,
    informational: 0,
  };
  const countsByCategory: Record<FindingCategory, number> = {
    correctness: 0,
    security: 0,
    performance: 0,
    reliability: 0,
    maintainability: 0,
    testing: 0,
    api_design: 0,
  };

  for (const finding of publishedFindings) {
    countsBySeverity[finding.severity] += 1;
    countsByCategory[finding.category] += 1;
  }

  const checkRunConclusion = resolveCheckRunConclusion({
    published: publishedFindings,
    failOnSeverity,
    isPartialReview: input.isPartialReview,
    abstained: input.abstained,
  });

  return {
    inlineFindings,
    summaryOnlyFindings,
    publishedFindings,
    suppressedFindings,
    checkRunConclusion,
    countsBySeverity,
    countsByCategory,
  };
}
