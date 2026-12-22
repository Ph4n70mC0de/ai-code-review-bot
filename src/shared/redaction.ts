import { redactSensitiveData } from './logger.js';

const REDACTED_MARKER = '[REDACTED]';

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
 * Redacts common secret literals (tokens, AWS keys, Slack tokens, JWTs, PEM keys)
 * from untrusted text snippets using the single canonical pattern set in `logger.ts`.
 */
export function redactUntrustedText(input: string): RedactedTextResult {
  const text = String(redactSensitiveData(input));
  const redacted = text !== input;
  const redactionsCount = Math.max(0, countMarkerOccurrences(text) - countMarkerOccurrences(input));

  return {
    text,
    redacted,
    redactionsCount,
  };
}

/**
 * Redacts common secret literals from code evidence snippets.
 */
export function redactCodeSnippet(snippet: string): string {
  return redactUntrustedText(snippet).text;
}
