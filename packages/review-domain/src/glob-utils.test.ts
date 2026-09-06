import { describe, expect, it } from 'vitest';
import { matchesGlob } from './glob-utils.js';

describe('matchesGlob', () => {
  it('matches exact paths', () => {
    expect(matchesGlob('src/index.ts', ['src/index.ts'])).toBe(true);
    expect(matchesGlob('src/index.ts', ['src/index.js'])).toBe(false);
  });

  it('matches with single-segment wildcard', () => {
    expect(matchesGlob('src/utils.ts', ['src/*.ts'])).toBe(true);
    expect(matchesGlob('src/utils.ts', ['src/*.js'])).toBe(false);
    expect(matchesGlob('src/nested/utils.ts', ['src/*.ts'])).toBe(false);
  });

  it('matches with double-segment wildcard', () => {
    expect(matchesGlob('src/nested/deep.ts', ['src/**/*.ts'])).toBe(true);
    expect(matchesGlob('src/index.ts', ['src/**/*.ts'])).toBe(true);
    expect(matchesGlob('lib/index.ts', ['src/**/*.ts'])).toBe(false);
  });

  it('matches multiple patterns', () => {
    expect(matchesGlob('docs/api.md', ['src/**', 'docs/**', 'tests/**'])).toBe(true);
    expect(matchesGlob('src/config.ts', ['src/**', 'docs/**'])).toBe(true);
    expect(matchesGlob('README.md', ['src/**', 'docs/**'])).toBe(false);
  });

  it('returns false for empty pattern list', () => {
    expect(matchesGlob('src/index.ts', [])).toBe(false);
  });
});
