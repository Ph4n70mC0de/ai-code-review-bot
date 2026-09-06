import type { Finding, Severity } from '@acrb/schemas';
import type { ReviewContext } from '@acrb/review-domain';

/**
 * A deterministic analyzer that inspects the review context and emits findings
 * that conform to the shared FindingSchema. Analyzers must not emit findings
 * they cannot back with evidence.
 *
 * Implementations should be stateless and idempotent: the same context must
 * always produce the same findings.
 */
export interface Analyzer {
  /** Human-readable name used in logs and review telemetry. */
  readonly name: string;
  /** Deterministic rule IDs this analyzer can emit, for policy configuration. */
  readonly ruleIds: readonly string[];
  /** Runs the analysis and returns validated findings. */
  analyze(context: ReviewContext): Promise<Finding[]>;
}

/** A line added to a file, with its 1-based line number in the new revision. */
export interface AddedLine {
  lineNumber: number;
  content: string;
  /** True when the line was added, not just context. */
  added: boolean;
}

/**
 * A pattern that detects a class of hardcoded secret. The `pattern` regex
 * should have at least one capturing group containing the secret.
 */
export interface SecretPattern {
  /** Rule ID assigned to findings from this pattern. */
  ruleId: string;
  /** Human-readable name for logs and findings. */
  name: string;
  /** Regex with at least one capturing group containing the secret. */
  pattern: RegExp;
  /** Severity for findings from this pattern. */
  severity: Severity;
  /** Confidence: 0..1. Patterns with high precision get higher confidence. */
  confidence: number;
}

/**
 * Interface for running an external analyzer tool (e.g. Semgrep, gitleaks)
 * that produces structured findings. The orchestrator manages tool lifecycle
 * and timeouts; implementations of this interface do the subprocess exec.
 */
export interface ExternalAnalyzer {
  readonly name: string;
  /** Runs the external tool and returns its normalized findings. */
  run(repoPath: string, changedFiles: readonly string[]): Promise<Finding[]>;
}
