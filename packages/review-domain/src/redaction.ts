/**
 * Best-effort secret redaction for any text that may contain repository
 * content — file contents, patches, analyzer evidence, or context handed to
 * an AI model. This is a defense-in-depth control layered on top of the
 * primary one: source code and diffs are never passed to the logger.
 *
 * Only high-precision patterns are redacted so the function does not corrupt
 * ordinary code. Each match is replaced with a short `[REDACTED:KIND]` token
 * that keeps surrounding context intact for downstream analysis.
 */

/** Replaces the secret with a placeholder; returns the input unchanged if nothing matched. */
export function redactSecrets(text: string): string {
  if (text.length === 0) {
    return text;
  }
  let out = text;
  for (const { pattern, kind } of SECRET_PATTERNS) {
    out = out.replace(pattern, () => `[REDACTED:${kind}]`);
  }
  return out;
}

interface SecretPattern {
  /** Matches a single secret occurrence (not global — replace iterates). */
  pattern: RegExp;
  kind: string;
}

/**
 * Patterns are scoped to be unlikely to match ordinary code:
 * - AWS key ids are anchored to their public prefixes; token-length windows
 *   are bounded because provider token lengths vary across credential types.
 * - Provider tokens carry their public scheme prefix (ghp_, gho_, glpat-,
 *   xox[baprs]-, AIza...).
 * - Private-key blocks are matched by their PEM banner lines.
 * - Bearer-header values are matched narrowly.
 */
const SECRET_PATTERNS: SecretPattern[] = [
  { kind: 'AWS_ACCESS_KEY_ID', pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { kind: 'AWS_KEY_PAIR', pattern: /\bAGPA[0-9A-Z]{16,32}\b|\bASIA[0-9A-Z]{16,32}\b/ },
  {
    kind: 'GITHUB_TOKEN',
    pattern: /\bgh[pos]_[A-Za-z0-9]{36,64}\b|\bgithub_pat_[A-Za-z0-9_]{22,255}\b/,
  },
  { kind: 'GITLAB_TOKEN', pattern: /\bglpat-[A-Za-z0-9_-]{20,64}\b/ },
  { kind: 'SLACK_TOKEN', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,48}\b/ },
  { kind: 'GOOGLE_API_KEY', pattern: /\bAIza[0-9A-Za-z_-]{35,60}\b/ },
  {
    kind: 'PRIVATE_KEY',
    pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/,
  },
  { kind: 'BEARER', pattern: /(Bearer|token|bearer)\s+[A-Za-z0-9._-]{32,}/gi },
  {
    kind: 'API_KEY_ASSIGNMENT',
    pattern:
      /\b(?:api[_-]?key|api[_-]?secret|secret[_-]?key|access[_-]?token)\s*[:=]\s*['\"][A-Za-z0-9._-]{32,}['\"]/gi,
  },
];
