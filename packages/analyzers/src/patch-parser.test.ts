import { describe, expect, it } from 'vitest';
import { parsePatch } from './patch-parser.js';

describe('parsePatch', () => {
  it('returns empty array for patches with no hunk headers', () => {
    expect(parsePatch('not a diff at all')).toEqual([]);
  });

  it('extracts added and context lines with correct line numbers', () => {
    const patch = [
      '@@ -10,3 +10,5 @@',
      ' const x = 1;',
      '-const y = 2;',
      '+const y = 3;',
      '+const z = 4;',
      ' return x + y;',
    ].join('\n');

    const result = parsePatch(patch);

    expect(result).toHaveLength(4);
    expect(result[0]).toMatchObject({ lineNumber: 10, content: 'const x = 1;', added: false });
    // Deletion at line 10 in old file doesn't advance new-file counter.
    expect(result[1]).toMatchObject({ lineNumber: 11, content: 'const y = 3;', added: true });
    expect(result[2]).toMatchObject({ lineNumber: 12, content: 'const z = 4;', added: true });
    expect(result[3]).toMatchObject({ lineNumber: 13, content: 'return x + y;', added: false });
  });

  it('handles the no-newline marker', () => {
    const patch = ['@@ -1,1 +1,2 @@', ' old line', '\\ No newline at end of file', '+new line'].join('\n');

    const result = parsePatch(patch);

    expect(result).toHaveLength(2);
    expect(result.find((l) => l.added)?.content).toBe('new line');
  });

  it('handles multiple hunks', () => {
    const patch = [
      '@@ -1,1 +1,2 @@',
      ' a',
      '+b',
      '@@ -5,1 +6,2 @@',
      ' c',
      '+d',
    ].join('\n');

    const result = parsePatch(patch);

    expect(result).toHaveLength(4);
    expect(result[1]?.lineNumber).toBe(2);
    expect(result[3]?.lineNumber).toBe(7);
  });

  it('handles empty context lines (space-prefixed)', () => {
    const patch = '@@ -1,2 +1,2 @@\n line1\n \n+added';
    const result = parsePatch(patch);

    expect(result).toHaveLength(3);
    expect(result[2]?.added).toBe(true);
  });
});
