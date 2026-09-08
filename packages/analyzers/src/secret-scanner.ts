import type { Finding } from '@acrb/schemas';
import type { ReviewContext } from '@acrb/review-domain';
import { parseFinding } from '@acrb/schemas';
import type { Analyzer, SecretPattern } from './types.js';
import { parseAllPatches } from './patch-parser.js';

/** Curated set of secret-detection patterns. Precision is prioritized over
 * recall: a false negative (missed secret) is less harmful than a false
 * positive (noisy PR comment) for the initial rollout.
 */
export const SECRET_PATTERNS: readonly SecretPattern[] = [
  {
    ruleId: 'SEC-SECRET-001',
    name: 'AWS access key ID',
    pattern: /\b(AKIA[0-9A-Z]{16})\b/,
    severity: 'critical',
    confidence: 0.95,
  },
  {
    ruleId: 'SEC-SECRET-002',
    name: 'AWS secret access key',
    pattern: /\b((?:[A-Z0-9]\/+=){2,}[A-Z0-9]{40,})\b/,
    severity: 'critical',
    confidence: 0.7,
  },
  {
    ruleId: 'SEC-SECRET-003',
    name: 'GitHub token',
    pattern: /\b(g(?:hp|ho|hsu|hs|ht)_[A-Za-z0-9_]{36,})\b/,
    severity: 'critical',
    confidence: 0.95,
  },
  {
    ruleId: 'SEC-SECRET-004',
    name: 'Generic API key assignment',
    pattern:
      /\b(api[_-]?key|apikey|api[_-]?secret|auth[_-]?token)\s*[=:]\s*['"]([A-Za-z0-9_\-]{16,})['"]/i,
    severity: 'high',
    confidence: 0.6,
  },
  {
    ruleId: 'SEC-SECRET-005',
    name: 'Private key block',
    pattern: /-----BEGIN\s+(?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/,
    severity: 'critical',
    confidence: 0.99,
  },
  {
    ruleId: 'SEC-SECRET-006',
    name: 'Database connection string with password',
    pattern: /\bpostgres(?:ql)?:\/\/[^:]+:([^@]+)@[^/]+\/[^/\s]+/i,
    severity: 'high',
    confidence: 0.8,
  },
];

/** Strips the matched secret value from the evidence for safe logging. */
function redactSecret(line: string, match: string): string {
  const idx = line.indexOf(match);
  if (idx < 0) return line.slice(0, 100);
  const prefix = line.slice(0, idx);
  const truncatedPrefix = prefix.length > 80 ? prefix.slice(-80) : prefix;
  return `${truncatedPrefix}${match.slice(0, 2)}[REDACTED]`;
}

/**
 * Deterministic secret scanner. Scans added lines in PR patches against
 * curated patterns. Only `+` lines are checked — pre-existing secrets in
 * unchanged code are not reported here (a separate repository-wide scan
 * handles those).
 */
export class SecretScanner implements Analyzer {
  readonly name = 'secret-scanner';
  readonly ruleIds = SECRET_PATTERNS.map((p) => p.ruleId);

  analyze(context: ReviewContext): Promise<Finding[]> {
    const findings: Finding[] = [];
    const patches = parseAllPatches(context.diff.changedFiles);

    for (const [filePath, lines] of patches) {
      for (const line of lines) {
        if (!line.added) continue;

        for (const pattern of SECRET_PATTERNS) {
          const match = pattern.pattern.exec(line.content);
          if (match) {
            const matched = match[0];
            findings.push(
              parseFinding({
                ruleId: pattern.ruleId,
                category: 'security',
                severity: pattern.severity,
                confidence: pattern.confidence,
                filePath,
                startLine: line.lineNumber,
                endLine: line.lineNumber,
                title: `${pattern.name} detected in source`,
                explanation: `A hardcoded ${pattern.name.toLowerCase()} was found in an added line. Secrets committed to version control can be leaked via repository access, logs, or forks.`,
                evidence: `Line ${line.lineNumber}: ${redactSecret(line.content, matched)}`,
                recommendation:
                  'Remove the secret from the source. Store it in a managed secret store (e.g. AWS Secrets Manager, GitHub Encrypted Secrets) and load it at runtime via environment variables. Rotate the exposed value immediately.',
              }),
            );
          }
        }
      }
    }

    return Promise.resolve(findings);
  }
}
