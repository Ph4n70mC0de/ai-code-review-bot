import { describe, expect, it } from 'vitest';
import { parsePatch, countAdditions, countDeletions } from './diff.js';

function patchWithTwoFiles(): string {
  return [
    'diff --git a/src/a.ts b/src/a.ts',
    'index 111..222 100644',
    '--- a/src/a.ts',
    '+++ b/src/a.ts',
    '@@ -1,3 +1,4 @@',
    ' ctx',
    '-old line',
    '+new line',
    '+extra',
    ' ctx2',
    'diff --git a/src/b.ts b/src/b.ts',
    'index 333..444 100644',
    '--- a/src/b.ts',
    '+++ b/src/b.ts',
    '@@ -10,2 +10,2 @@',
    '-b-only',
    '+b-new',
    '\\ No newline at end of file',
  ].join('\n');
}

describe('parsePatch', () => {
  it('parses multiple files with hunks and line numbers', () => {
    const files = parsePatch(patchWithTwoFiles());
    expect(files).toHaveLength(2);

    const a = files[0]!;
    expect(a.path).toBe('src/a.ts');
    expect(a.hunks).toHaveLength(1);
    const hunk = a.hunks[0]!;
    expect(hunk.header).toBe('@@ -1,3 +1,4 @@');
    expect(hunk.oldStart).toBe(1);
    expect(hunk.newStart).toBe(1);
    expect(hunk.lines.map((l) => l.type)).toEqual(['context', 'del', 'add', 'add', 'context']);
    // old numbers only on context/del; new numbers only on context/add
    expect(hunk.lines[0]!.oldNumber).toBe(1);
    expect(hunk.lines[0]!.newNumber).toBe(1);
    expect(hunk.lines[1]!.oldNumber).toBe(2);
    expect(hunk.lines[1]!.newNumber).toBeUndefined();
    expect(hunk.lines[2]!.oldNumber).toBeUndefined();
    expect(hunk.lines[2]!.newNumber).toBe(2);
    expect(a.additions).toBe(2);
    expect(a.deletions).toBe(1);
  });

  it('handles single-line hunks (no explicit counts)', () => {
    const files = parsePatch(
      'diff --git a/x.txt b/x.txt\n--- a/x.txt\n+++ b/x.txt\n@@ -1 +1 @@\n-hello\n+world\n',
    );
    expect(files[0]!.hunks[0]!.oldStart).toBe(1);
    expect(files[0]!.hunks[0]!.oldLines).toBe(1);
    expect(files[0]!.hunks[0]!.newStart).toBe(1);
    expect(files[0]!.hunks[0]!.newLines).toBe(1);
  });

  it('drops binary-only files with no patch hunks', () => {
    const files = parsePatch(
      'diff --git a/x.bin b/x.bin\nindex 111..222 100644\nBinary files differ\n',
    );
    expect(files).toHaveLength(0);
  });

  it('reports zero counts for an empty patch', () => {
    expect(parsePatch('')).toHaveLength(0);
    expect(countAdditions([])).toBe(0);
    expect(countDeletions(parsePatch(patchWithTwoFiles()))).toBe(2);
  });
});
