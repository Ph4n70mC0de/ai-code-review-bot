import { describe, expect, it } from 'vitest';
import {
  isCommentableDiffLine,
  parseUnifiedDiffPatch,
} from '../../../src/domain/review/diff-parser.js';

describe('unified diff patch parser', () => {
  it('parses multi-hunk unified patches with additions, deletions, context, and no-newline markers', () => {
    const patch = [
      '@@ -10,4 +10,5 @@ export function verify(x: string) {',
      '   const clean = x.trim();',
      '-  return clean.length > 0;',
      '+  if (clean.length === 0) {',
      '+    return false;',
      '+  }',
      '   return true;',
      '@@ -25 +26 @@ export function singleLine() {',
      '-  return 1;',
      '+  return 2;',
      '\\ No newline at end of file',
    ].join('\n');

    const parsed = parseUnifiedDiffPatch(patch);
    expect(parsed.hunks).toHaveLength(2);

    expect(parsed.addedLines).toEqual([11, 12, 13, 26]);
    expect(parsed.deletedLines).toEqual([11, 25]);
    expect(parsed.changedRightLines.has(11)).toBe(true);
    expect(parsed.changedRightLines.has(12)).toBe(true);
    expect(parsed.changedRightLines.has(13)).toBe(true);
    expect(parsed.changedRightLines.has(26)).toBe(true);
    expect(parsed.changedRightLines.has(10)).toBe(false);

    expect(parsed.commentableRightLines.has(10)).toBe(true);
    expect(parsed.commentableRightLines.has(14)).toBe(true);
    expect(parsed.commentableLeftLines.has(11)).toBe(true);
    expect(parsed.commentableLeftLines.has(25)).toBe(true);
  });

  it('checks commentable diff lines accurately for RIGHT and LEFT sides', () => {
    const patch = ['@@ -1,2 +1,3 @@', ' line1', '+added2', '-removed2'].join('\n');

    const parsed = parseUnifiedDiffPatch(patch);
    expect(isCommentableDiffLine(parsed, 1, 'RIGHT')).toBe(true);
    expect(isCommentableDiffLine(parsed, 2, 'RIGHT')).toBe(true);
    expect(isCommentableDiffLine(parsed, 99, 'RIGHT')).toBe(false);
    // LEFT side is deletions-only in GitHub's PR Reviews API (context line 1 is excluded).
    expect(isCommentableDiffLine(parsed, 1, 'LEFT')).toBe(false);
    expect(isCommentableDiffLine(parsed, 2, 'LEFT')).toBe(true);
    expect(isCommentableDiffLine(parsed, 3, 'LEFT')).toBe(false);
  });

  it('handles empty or undefined patch safely', () => {
    const empty = parseUnifiedDiffPatch(undefined);
    expect(empty.hunks).toEqual([]);
    expect(empty.addedLines).toEqual([]);
    expect(empty.changedRightLines.size).toBe(0);
  });
});
