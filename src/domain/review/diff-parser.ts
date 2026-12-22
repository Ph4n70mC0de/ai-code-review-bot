export type DiffSide = 'LEFT' | 'RIGHT';

export interface DiffLine {
  readonly type: 'context' | 'add' | 'delete';
  readonly content: string;
  readonly oldLineNumber: number | null;
  readonly newLineNumber: number | null;
}

export interface DiffHunk {
  readonly oldStart: number;
  readonly oldCount: number;
  readonly newStart: number;
  readonly newCount: number;
  readonly header: string;
  readonly lines: readonly DiffLine[];
}

export interface ParsedDiffPatch {
  readonly hunks: readonly DiffHunk[];
  readonly addedLines: readonly number[];
  readonly deletedLines: readonly number[];
  readonly changedRightLines: ReadonlySet<number>;
  readonly commentableRightLines: ReadonlySet<number>;
  readonly commentableLeftLines: ReadonlySet<number>;
}

const HUNK_HEADER_REGEX = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

/**
 * Parses a unified diff patch string into structured hunks and changed/commentable line maps.
 */
export function parseUnifiedDiffPatch(patch: string | undefined): ParsedDiffPatch {
  if (!patch || patch.trim().length === 0) {
    return {
      hunks: [],
      addedLines: [],
      deletedLines: [],
      changedRightLines: new Set<number>(),
      commentableRightLines: new Set<number>(),
      commentableLeftLines: new Set<number>(),
    };
  }

  const hunks: DiffHunk[] = [];
  const addedLines: number[] = [];
  const deletedLines: number[] = [];
  const changedRightLines = new Set<number>();
  const commentableRightLines = new Set<number>();
  const commentableLeftLines = new Set<number>();

  const rawLines = patch.split(/\r?\n/);
  let currentHunk: {
    oldStart: number;
    oldCount: number;
    newStart: number;
    newCount: number;
    header: string;
    lines: DiffLine[];
    oldCursor: number;
    newCursor: number;
    oldRemaining: number;
    newRemaining: number;
  } | null = null;

  for (const rawLine of rawLines) {
    const headerMatch = HUNK_HEADER_REGEX.exec(rawLine);
    if (headerMatch) {
      if (currentHunk) {
        hunks.push({
          oldStart: currentHunk.oldStart,
          oldCount: currentHunk.oldCount,
          newStart: currentHunk.newStart,
          newCount: currentHunk.newCount,
          header: currentHunk.header,
          lines: currentHunk.lines,
        });
      }

      const oldStart = Number(headerMatch[1]);
      const oldCount = headerMatch[2] !== undefined ? Number(headerMatch[2]) : 1;
      const newStart = Number(headerMatch[3]);
      const newCount = headerMatch[4] !== undefined ? Number(headerMatch[4]) : 1;

      currentHunk = {
        oldStart,
        oldCount,
        newStart,
        newCount,
        header: rawLine,
        lines: [],
        oldCursor: oldStart,
        newCursor: newStart,
        oldRemaining: oldCount,
        newRemaining: newCount,
      };
      continue;
    }

    if (!currentHunk) {
      continue;
    }

    if (rawLine.startsWith('\\ No newline at end of file')) {
      continue;
    }

    const prefix = rawLine[0];
    const content = rawLine.slice(1);

    if (prefix === '+') {
      if (currentHunk.newRemaining <= 0) {
        continue;
      }
      const lineNum = currentHunk.newCursor;
      currentHunk.newCursor += 1;
      currentHunk.newRemaining -= 1;
      addedLines.push(lineNum);
      changedRightLines.add(lineNum);
      commentableRightLines.add(lineNum);
      currentHunk.lines.push({
        type: 'add',
        content,
        oldLineNumber: null,
        newLineNumber: lineNum,
      });
    } else if (prefix === '-') {
      if (currentHunk.oldRemaining <= 0) {
        continue;
      }
      const lineNum = currentHunk.oldCursor;
      currentHunk.oldCursor += 1;
      currentHunk.oldRemaining -= 1;
      deletedLines.push(lineNum);
      commentableLeftLines.add(lineNum);
      currentHunk.lines.push({
        type: 'delete',
        content,
        oldLineNumber: lineNum,
        newLineNumber: null,
      });
    } else if (prefix === ' ' || rawLine === '') {
      // Bound context lines by hunk header counts so trailing newlines never create phantom lines.
      if (currentHunk.oldRemaining <= 0 || currentHunk.newRemaining <= 0) {
        continue;
      }
      const oldLine = currentHunk.oldCursor;
      const newLine = currentHunk.newCursor;
      currentHunk.oldCursor += 1;
      currentHunk.newCursor += 1;
      currentHunk.oldRemaining -= 1;
      currentHunk.newRemaining -= 1;
      // GitHub PR Reviews API accepts unchanged context lines on RIGHT only (LEFT is deletions-only).
      commentableRightLines.add(newLine);
      currentHunk.lines.push({
        type: 'context',
        content,
        oldLineNumber: oldLine,
        newLineNumber: newLine,
      });
    }
  }

  if (currentHunk) {
    hunks.push({
      oldStart: currentHunk.oldStart,
      oldCount: currentHunk.oldCount,
      newStart: currentHunk.newStart,
      newCount: currentHunk.newCount,
      header: currentHunk.header,
      lines: currentHunk.lines,
    });
  }

  return {
    hunks,
    addedLines,
    deletedLines,
    changedRightLines,
    commentableRightLines,
    commentableLeftLines,
  };
}

/**
 * Checks whether a target line and diff side exist in the parsed unified diff patch.
 */
export function isCommentableDiffLine(
  parsed: ParsedDiffPatch,
  line: number,
  side: DiffSide,
): boolean {
  if (!Number.isInteger(line) || line <= 0) {
    return false;
  }
  return side === 'RIGHT'
    ? parsed.commentableRightLines.has(line)
    : parsed.commentableLeftLines.has(line);
}

/**
 * Verifies that both endpoints of a multi-line review comment belong to the same unified diff hunk.
 */
export function areLinesInSameHunk(
  parsed: ParsedDiffPatch,
  lineStart: number,
  lineEnd: number,
  side: DiffSide,
): boolean {
  if (!Number.isInteger(lineStart) || !Number.isInteger(lineEnd) || lineStart <= 0) {
    return false;
  }
  if (lineEnd < lineStart) {
    return false;
  }

  for (const hunk of parsed.hunks) {
    let hasStart = false;
    let hasEnd = false;
    for (const line of hunk.lines) {
      if (side === 'LEFT' && line.type !== 'delete') {
        continue;
      }
      const num = side === 'RIGHT' ? line.newLineNumber : line.oldLineNumber;
      if (num === null) {
        continue;
      }
      if (num === lineStart) {
        hasStart = true;
      }
      if (num === lineEnd) {
        hasEnd = true;
      }
      if (hasStart && hasEnd) {
        return true;
      }
    }
  }

  return false;
}
