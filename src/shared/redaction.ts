import { redactSensitiveData } from './logger.js';

const REDACTED_MARKER = '[REDACTED]';
const AWS_ACCESS_KEY_REGEX = /(?:AKIA|ASIA)[0-9A-Z]{16}/g;
const PEM_HEADER_REGEX = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*$/g;
const TRUNCATED_PEM_INLINE_REGEX = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;

export interface RedactedTextResult {
  readonly text: string;
  readonly redacted: boolean;
  readonly redactionsCount: number;
}

function countMarkerOccurrences(value: string): number {
  let count = 0;
  let index = 0;
  let found = value.indexOf(REDACTED_MARKER, index);
  while (found !== -1) {
    count += 1;
    index = found + REDACTED_MARKER.length;
    found = value.indexOf(REDACTED_MARKER, index);
  }
  return count;
}

/**
 * Redacts common secret literals (tokens, AWS keys, PEM headers) from untrusted text snippets
 * and reports whether any redaction was applied.
 */
export function redactUntrustedText(input: string): RedactedTextResult {
  const baseRedacted = String(redactSensitiveData(input));
  const text = baseRedacted
    .replace(AWS_ACCESS_KEY_REGEX, REDACTED_MARKER)
    .replace(PEM_HEADER_REGEX, REDACTED_MARKER)
    .replace(TRUNCATED_PEM_INLINE_REGEX, REDACTED_MARKER);

  const redacted = text !== input;
  const redactionsCount = Math.max(0, countMarkerOccurrences(text) - countMarkerOccurrences(input));

  return {
    text,
    redacted,
    redactionsCount,
  };
}

/**
 * Redacts common secret literals (tokens, AWS keys, PEM headers) from code evidence snippets.
 */
export function redactCodeSnippet(snippet: string): string {
  return redactUntrustedText(snippet).text;
}
