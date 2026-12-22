import type {
  CandidateFinding,
  FindingCategory,
  FindingSeverity,
} from '../../src/domain/finding/types.js';

export interface ExpectedFindingSpec {
  readonly path: string;
  readonly lineStart: number;
  readonly lineEnd: number;
  readonly category: FindingCategory;
  readonly severity: FindingSeverity;
  readonly cweId: string | null;
}

export interface EvaluatedCaseResult {
  readonly caseId: string;
  readonly expected: readonly ExpectedFindingSpec[];
  readonly predicted: readonly CandidateFinding[];
  readonly estimatedCostUsd: number;
  readonly latencyMs: number;
}

export interface EvaluationMetricsSummary {
  readonly totalCases: number;
  readonly totalExpected: number;
  readonly totalPredicted: number;
  readonly truePositives: number;
  readonly falsePositives: number;
  readonly falseNegatives: number;
  readonly duplicates: number;
  readonly precision: number;
  readonly recall: number;
  readonly falsePositiveRate: number;
  readonly locationAccuracy: number;
  readonly severityAgreement: number;
  readonly actionabilityRate: number;
  readonly resourceRelevanceRate: number;
  readonly duplicateRate: number;
  readonly averageCostUsd: number;
  readonly averageLatencyMs: number;
}

function findingsMatch(expected: ExpectedFindingSpec, actual: CandidateFinding): boolean {
  if (expected.path !== actual.path) {
    return false;
  }
  if (expected.category !== actual.category) {
    return false;
  }
  if (expected.cweId !== null && expected.cweId !== actual.cwe_id) {
    return false;
  }
  return actual.line_start <= expected.lineEnd && actual.line_end >= expected.lineStart;
}

/**
 * Computes Section 16.6 evaluation metrics across synthetic PR benchmark cases.
 */
export function computeEvaluationMetrics(
  cases: readonly EvaluatedCaseResult[],
): EvaluationMetricsSummary {
  let totalExpected = 0;
  let totalPredicted = 0;
  let truePositives = 0;
  let falsePositives = 0;
  let duplicates = 0;
  let locationMatches = 0;
  let severityMatches = 0;
  let actionableCount = 0;
  let resourceRelevantCount = 0;
  let totalCostUsd = 0;
  let totalLatencyMs = 0;

  for (const item of cases) {
    totalExpected += item.expected.length;
    totalPredicted += item.predicted.length;
    totalCostUsd += item.estimatedCostUsd;
    totalLatencyMs += item.latencyMs;

    const seenKeys = new Set<string>();
    const matchedExpectedIndices = new Set<number>();

    for (const actual of item.predicted) {
      const dedupeKey = `${actual.path}|${String(actual.line_start)}|${actual.category}|${actual.cwe_id ?? ''}`;
      if (seenKeys.has(dedupeKey)) {
        duplicates += 1;
      } else {
        seenKeys.add(dedupeKey);
      }

      if (actual.recommendation.trim().length >= 10) {
        actionableCount += 1;
      }
      if (actual.category !== 'security' || actual.resource_ids.length > 0) {
        resourceRelevantCount += 1;
      }

      const matchIndex = item.expected.findIndex(
        (exp, idx) => !matchedExpectedIndices.has(idx) && findingsMatch(exp, actual),
      );

      if (matchIndex >= 0) {
        matchedExpectedIndices.add(matchIndex);
        truePositives += 1;

        const expected = item.expected[matchIndex];
        if (expected) {
          if (actual.line_start === expected.lineStart && actual.line_end === expected.lineEnd) {
            locationMatches += 1;
          }
          if (actual.severity === expected.severity) {
            severityMatches += 1;
          }
        }
      } else {
        falsePositives += 1;
      }
    }
  }

  const falseNegatives = Math.max(0, totalExpected - truePositives);
  const precision =
    totalPredicted === 0 ? (totalExpected === 0 ? 1 : 0) : truePositives / totalPredicted;
  const recall = totalExpected === 0 ? 1 : truePositives / totalExpected;
  const falsePositiveRate = totalPredicted === 0 ? 0 : falsePositives / totalPredicted;
  const locationAccuracy = truePositives === 0 ? 1 : locationMatches / truePositives;
  const severityAgreement = truePositives === 0 ? 1 : severityMatches / truePositives;
  const actionabilityRate = totalPredicted === 0 ? 1 : actionableCount / totalPredicted;
  const resourceRelevanceRate = totalPredicted === 0 ? 1 : resourceRelevantCount / totalPredicted;
  const duplicateRate = totalPredicted === 0 ? 0 : duplicates / totalPredicted;
  const count = Math.max(1, cases.length);

  return {
    totalCases: cases.length,
    totalExpected,
    totalPredicted,
    truePositives,
    falsePositives,
    falseNegatives,
    duplicates,
    precision,
    recall,
    falsePositiveRate,
    locationAccuracy,
    severityAgreement,
    actionabilityRate,
    resourceRelevanceRate,
    duplicateRate,
    averageCostUsd: totalCostUsd / count,
    averageLatencyMs: totalLatencyMs / count,
  };
}
