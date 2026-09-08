import type { Finding } from '@acrb/schemas';
import type { ReviewContext } from '@acrb/review-domain';
import { parseFinding } from '@acrb/schemas';
import { parseAllPatches } from './patch-parser.js';
import type { Analyzer } from './types.js';

/**
 * A code pattern that indicates a potential security or reliability issue.
 */
export interface CodePattern {
  /** Rule ID assigned to findings. */
  ruleId: string;
  /** Human-readable name. */
  name: string;
  /** Regex tested against each added line. */
  pattern: RegExp;
  /** Category for the finding. */
  category: Finding['category'];
  severity: Finding['severity'];
  /** Confidence: 0..1. */
  confidence: number;
  /** Explanation appended to the finding. */
  explanation: string;
  /** Remediation recommendation. */
  recommendation: string;
}

/** Curated set of dangerous API patterns. Each is backed by a known vulnerability
 * class and scored for precision. False positives are preferred over false
 * negatives for the initial rollout — a missed injection is worse than a noisy
 * comment the developer can mark as a false positive.
 */
export const DANGEROUS_PATTERNS: readonly CodePattern[] = [
  {
    ruleId: 'SEC-API-001',
    name: 'eval usage',
    pattern: /\beval\s*\(/,
    category: 'security',
    severity: 'high',
    confidence: 0.85,
    explanation:
      'eval executes arbitrary JavaScript from a string, enabling code injection if the input is attacker-controlled.',
    recommendation: 'Use JSON.parse or a safe deserialization method instead of eval.',
  },
  {
    ruleId: 'SEC-API-002',
    name: 'child_process exec',
    pattern: /\b(?:exec|execSync|execFile|execFileSync)\s*\(\s*['"`]/,
    category: 'security',
    severity: 'high',
    confidence: 0.75,
    explanation:
      'Executing shell commands from user input enables command injection. Even with a literal string, dynamic inputs downstream can make this exploitable.',
    recommendation:
      'Use execFile with an argument array and explicit cwd, never a shell string. Validate and sanitize all inputs.',
  },
  {
    ruleId: 'SEC-API-003',
    name: 'innerHTML assignment',
    pattern: /\.\s*innerHTML\s*=/,
    category: 'security',
    severity: 'medium',
    confidence: 0.7,
    explanation:
      'Assigning to innerHTML injects unescaped HTML, enabling cross-site scripting (XSS) if the content comes from user input.',
    recommendation:
      'Use textContent or a sanitization library for HTML content. Never set innerHTML from untrusted input.',
  },
  {
    ruleId: 'SEC-API-004',
    name: 'dangerouslySetInnerHTML usage',
    pattern: /\bdangerouslySetInnerHTML\b/,
    category: 'security',
    severity: 'medium',
    confidence: 0.8,
    explanation:
      'dangerouslySetInnerHTML bypasses React XSS protections. If the HTML is derived from user input, it enables script injection.',
    recommendation:
      'Sanitize HTML with a library like DOMPurify before passing it to dangerouslySetInnerHTML, or avoid it entirely.',
  },
  {
    ruleId: 'SEC-API-005',
    name: 'SQL string concatenation',
    pattern: /\b(?:query|queryAsync|execute|exec)\s*\(\s*(?:`[^`]*\$\{|'[^']*'\s*\+|"[^"]*"\s*\+)/i,
    category: 'security',
    severity: 'high',
    confidence: 0.65,
    explanation:
      'Building SQL queries by string concatenation allows SQL injection. The model layer cannot distinguish code from data.',
    recommendation:
      'Use parameterized queries or a query builder with bound parameters. Never concatenate user input into a SQL string.',
  },
  {
    ruleId: 'SEC-API-006',
    name: 'document.write usage',
    pattern: /\bdocument\s*\.\s*write\s*\(/,
    category: 'security',
    severity: 'medium',
    confidence: 0.75,
    explanation:
      'document.write injects HTML into the page and can lead to XSS or content injection if the input is untrusted.',
    recommendation:
      'Use DOM manipulation methods (textContent, appendChild) instead of document.write.',
  },
];

/**
 * Deterministic dangerous-API-pattern analyzer. Scans added lines in PR
 * patches for known unsafe API usage.
 */
export class DangerousApiAnalyzer implements Analyzer {
  readonly name = 'dangerous-api-analyzer';
  readonly ruleIds = DANGEROUS_PATTERNS.map((p) => p.ruleId);

  analyze(context: ReviewContext): Promise<Finding[]> {
    const findings: Finding[] = [];
    const patches = parseAllPatches(context.diff.changedFiles);

    for (const [filePath, lines] of patches) {
      for (const line of lines) {
        if (!line.added) continue;

        for (const pattern of DANGEROUS_PATTERNS) {
          if (pattern.pattern.test(line.content)) {
            findings.push(
              parseFinding({
                ruleId: pattern.ruleId,
                category: pattern.category,
                severity: pattern.severity,
                confidence: pattern.confidence,
                filePath,
                startLine: line.lineNumber,
                endLine: line.lineNumber,
                title: pattern.name,
                explanation: pattern.explanation,
                evidence: `Line ${line.lineNumber}: ${line.content.trim().slice(0, 120)}`,
                recommendation: pattern.recommendation,
              }),
            );
          }
        }
      }
    }

    return Promise.resolve(findings);
  }
}
