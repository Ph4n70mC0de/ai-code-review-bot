import { describe, expect, it } from 'vitest';
import { estimateTokens, CHARS_PER_TOKEN } from './token-utils.js';

describe('estimateTokens', () => {
  it('returns 0 for empty strings', () => {
    expect(estimateTokens('')).toBe(0);
  });

  it('estimates based on character count divided by CHARS_PER_TOKEN', () => {
    const text = 'a'.repeat(CHARS_PER_TOKEN * 10);
    expect(estimateTokens(text)).toBe(10);
  });

  it('rounds up for partial tokens', () => {
    expect(estimateTokens('a'.repeat(CHARS_PER_TOKEN + 1))).toBe(2);
  });

  it('handles realistic code snippets', () => {
    const snippet = 'function add(a: number, b: number): number { return a + b; }';
    const expected = Math.ceil(snippet.length / CHARS_PER_TOKEN);
    expect(estimateTokens(snippet)).toBe(expected);
  });
});
