import { type FindingSeverity, type FindingSource, buildStableFindingId } from './types.js';
import type { ValidatedFinding } from './validator.js';

export interface DeduplicateFindingsResult {
  readonly findings: readonly ValidatedFinding[];
  readonly mergedDuplicatesCount: number;
}

const SEVERITY_RANK: Readonly<Record<FindingSeverity, number>> = {
  critical: 5,
  high: 4,
  medium: 3,
  low: 2,
  informational: 1,
};

function isDeterministicRuleId(ruleId: string | undefined): boolean {
  return (
    ruleId !== undefined &&
    (ruleId.startsWith('builtin.') ||
      ruleId.startsWith('semgrep.') ||
      ruleId.startsWith('local.') ||
      ruleId.startsWith('resources.semgrep.'))
  );
}

function titleTokenJaccard(a: string, b: string): number {
  const toSet = (s: string): Set<string> =>
    new Set(
      s
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((t) => t.length >= 3),
    );
  const setA = toSet(a);
  const setB = toSet(b);
  if (setA.size === 0 || setB.size === 0) {
    return 0;
  }
  let intersection = 0;
  for (const token of setA) {
    if (setB.has(token)) {
      intersection += 1;
    }
  }
  return intersection / (setA.size + setB.size - intersection);
}

function linesWithinTolerance(
  a: ValidatedFinding,
  b: ValidatedFinding,
  tolerance: number,
): boolean {
  return a.line_start <= b.line_end + tolerance && b.line_start <= a.line_end + tolerance;
}

function isCompatibleCwe(a: ValidatedFinding, b: ValidatedFinding): boolean {
  if (a.cwe_id !== null && b.cwe_id !== null) {
    return a.cwe_id === b.cwe_id;
  }
  return true;
}

function areOverlappingFindings(a: ValidatedFinding, b: ValidatedFinding): boolean {
  if (a.finding_id === b.finding_id && a.path === b.path && a.side === b.side) {
    return true;
  }

  if (a.path !== b.path || a.side !== b.side || a.category !== b.category) {
    return false;
  }

  const sameOrMissingCwe = a.cwe_id !== null && b.cwe_id !== null && a.cwe_id === b.cwe_id;
  if (sameOrMissingCwe && linesWithinTolerance(a, b, 2)) {
    return true;
  }

  const mixedSources =
    (a.source.includes('static-analysis') && b.source.includes('ai')) ||
    (a.source.includes('ai') && b.source.includes('static-analysis'));

  if (mixedSources && linesWithinTolerance(a, b, 1) && isCompatibleCwe(a, b)) {
    return true;
  }

  if (a.cwe_id === null && b.cwe_id === null) {
    if (a.rule_id !== undefined && a.rule_id === b.rule_id && linesWithinTolerance(a, b, 0)) {
      return true;
    }
    return (
      a.line_start === b.line_start &&
      a.line_end === b.line_end &&
      titleTokenJaccard(a.title, b.title) >= 0.4
    );
  }

  return linesWithinTolerance(a, b, 0) && isCompatibleCwe(a, b);
}

function pickPreferredText(
  primary: string,
  secondary: string,
  preferSecondaryProse: boolean,
): string {
  if (preferSecondaryProse && secondary.trim().length > 0) {
    return secondary;
  }
  return secondary.length > primary.length ? secondary : primary;
}

function mergeTwoFindings(a: ValidatedFinding, b: ValidatedFinding): ValidatedFinding {
  const aRank = SEVERITY_RANK[a.severity];
  const bRank = SEVERITY_RANK[b.severity];
  const severity: FindingSeverity = bRank > aRank ? b.severity : a.severity;
  const confidence = Math.max(a.confidence, b.confidence);

  const sourceSet = new Set<FindingSource>([...a.source, ...b.source]);
  const mergedSources: FindingSource[] = [];
  if (sourceSet.has('ai')) {
    mergedSources.push('ai');
  }
  if (sourceSet.has('static-analysis')) {
    mergedSources.push('static-analysis');
  }

  // Prefer AI contextual prose when corroborated by static analysis.
  const aIsStaticOnly = a.source.length === 1 && a.source[0] === 'static-analysis';
  const bHasAi = b.source.includes('ai');
  const preferBProse = aIsStaticOnly && bHasAi;
  const preferAProse =
    b.source.length === 1 && b.source[0] === 'static-analysis' && a.source.includes('ai');

  const locationHolder =
    a.inlineEligible && !b.inlineEligible
      ? a
      : b.inlineEligible && !a.inlineEligible
        ? b
        : aRank >= bRank
          ? a
          : b;

  const preferredRuleId = isDeterministicRuleId(a.rule_id)
    ? a.rule_id
    : isDeterministicRuleId(b.rule_id)
      ? b.rule_id
      : (a.rule_id ?? b.rule_id);

  const mergedResources = Array.from(new Set([...a.resource_ids, ...b.resource_ids])).slice(0, 10);
  const cweId = a.cwe_id ?? b.cwe_id;
  const owaspReference = a.owasp_reference ?? b.owasp_reference;
  const ruleIdForStableId = preferredRuleId ?? cweId ?? `merged.${a.category}`;

  const findingId = buildStableFindingId({
    ruleId: ruleIdForStableId,
    path: locationHolder.path,
    lineStart: locationHolder.line_start,
    category: a.category,
  });

  const base: ValidatedFinding = {
    schema_version: '1.0',
    finding_id: findingId,
    ...(preferredRuleId !== undefined ? { rule_id: preferredRuleId } : {}),
    category: a.category,
    severity,
    confidence,
    title: preferAProse ? a.title : pickPreferredText(a.title, b.title, preferBProse),
    path: locationHolder.path,
    line_start: locationHolder.line_start,
    line_end: locationHolder.line_end,
    side: locationHolder.side,
    evidence: a.evidence.length >= b.evidence.length ? a.evidence : b.evidence,
    problem: preferAProse ? a.problem : pickPreferredText(a.problem, b.problem, preferBProse),
    impact: preferAProse ? a.impact : pickPreferredText(a.impact, b.impact, preferBProse),
    recommendation: preferAProse
      ? a.recommendation
      : pickPreferredText(a.recommendation, b.recommendation, preferBProse),
    code_example: a.code_example ?? b.code_example,
    cwe_id: cweId,
    owasp_reference: owaspReference,
    resource_ids: mergedResources,
    source: mergedSources,
    requires_human_confirmation: true,
    inlineEligible: locationHolder.inlineEligible,
    language: locationHolder.language,
    ...(locationHolder.locationDowngradeReason !== undefined
      ? { locationDowngradeReason: locationHolder.locationDowngradeReason }
      : {}),
  };

  return base;
}

/**
 * Deduplicates overlapping findings across static analysis and AI outputs while preserving
 * corroborated source attribution, strongest evidence, and inline-eligible coordinates.
 */
export function deduplicateValidatedFindings(
  findings: readonly ValidatedFinding[],
): DeduplicateFindingsResult {
  const merged: ValidatedFinding[] = [];
  let mergedDuplicatesCount = 0;

  for (const candidate of findings) {
    const existingIndex = merged.findIndex((item) => areOverlappingFindings(item, candidate));
    if (existingIndex === -1) {
      merged.push(candidate);
      continue;
    }

    const existing = merged[existingIndex];
    if (existing) {
      merged[existingIndex] = mergeTwoFindings(existing, candidate);
      mergedDuplicatesCount += 1;
    }
  }

  return {
    findings: merged,
    mergedDuplicatesCount,
  };
}
