/** Characters per token, used for a rough estimate. */
export const CHARS_PER_TOKEN = 4;

/**
 * Rough token count for a text blob, based on character length. Accurate enough
 * for budget enforcement — the AI engine's tokenizer is the source of truth
 * for exact counts, but this avoids a hard dependency on a tokenizer at the
 * orchestration layer.
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0;
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}
