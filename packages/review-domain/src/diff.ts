/**
 * A single line within a unified-diff hunk. `content` is the literal line text
 * including the leading marker (` `, `+`, or `-`). Line numbers are set only
 * for the side(s) affected; a pure addition has no `oldNumber`, a pure
 * deletion has no `newNumber`.
 */
export interface DiffLine {
  type: 'context' | 'add' | 'del';
  content: string;
  newNumber?: number;
  oldNumber?: number;
}

export interface Hunk {
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLine[];
}

export interface DiffFile {
  /** Repo-relative POSIX path from the `+++` (new) side of the diff. */
  path: string;
  /** True when the file exists on the head revision (false = deleted). */
  newFile: boolean;
  /** Parsed hunks. Empty for binary or no-patch files. */
  hunks: Hunk[];
  additions: number;
  deletions: number;
}

/** Matches `@@ -oldStart,oldLines +newStart,newLines @@ [section]`. */
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:[ \t]([^\r\n]*))?$/;
/** Matches `--- a/path` or `--- /dev/null`. */
const OLD_HEADER = /^--- (a\/.*|\/dev\/null)/;
/** Matches `+++ b/path` or `+++ /dev/null`. */
const NEW_HEADER = /^\+\+\+ (b\/.*|\/dev\/null)/;
/** File boundary on modern git diffs: `diff --git a/x b/x`. */
const DIFF_GIT = /^diff --git /;

/**
 * Parses a unified diff (the `patch` field GitHub returns per PR file) into
 * structured records. Binary files, which carry no patch hunks, are skipped
 * because they cannot produce line-targeted findings.
 */
export function parsePatch(patch: string): DiffFile[] {
  const files: DiffFile[] = [];

  let current: DiffFile | null = null;
  let currentHunk: Hunk | null = null;
  let oldNum = 0;
  let newNum = 0;

  const flushHunk = (): void => {
    if (current !== null && currentHunk !== null) {
      current.hunks.push(currentHunk);
    }
    currentHunk = null;
  };
  const flushFile = (): void => {
    flushHunk();
    if (current !== null) {
      files.push(current);
      current = null;
    }
  };

  for (const line of patch.split(/\r?\n/)) {
    if (DIFF_GIT.test(line)) {
      // Only a `diff --git` line delimits files; emit the previous file.
      flushFile();
      continue;
    }

    const newMatch = NEW_HEADER.exec(line);
    if (newMatch !== null) {
      // The +++ header appears inside the current file's block; it refines the
      // path (and marks the file present on the head revision) but must not
      // close the file.
      const rawPath = newMatch[1] ?? '';
      const isNull = rawPath === '/dev/null';
      const newPath = isNull ? '' : rawPath.replace(/^b\//, '');
      if (current !== null) {
        if (newPath !== '') {
          current.path = newPath;
        }
        current.newFile = !isNull;
      } else {
        current = { path: newPath, newFile: !isNull, hunks: [], additions: 0, deletions: 0 };
      }
      continue;
    }

    const oldMatch = OLD_HEADER.exec(line);
    if (oldMatch !== null) {
      // The --- header opens a file only when none is open (diffs without a
      // `diff --git` line). Otherwise it belongs to the already-open file.
      if (current === null) {
        const rawPath = oldMatch[1] ?? '';
        const isNull = rawPath === '/dev/null';
        current = {
          path: isNull ? '' : rawPath.replace(/^a\//, ''),
          newFile: !isNull,
          hunks: [],
          additions: 0,
          deletions: 0,
        };
      }
      continue;
    }

    const hunkMatch = HUNK_HEADER.exec(line);
    if (hunkMatch !== null) {
      // A hunk header stays within the current file. Emit the file's previous
      // hunk, if any, then start a new one.
      if (current === null) {
        current = { path: '', newFile: true, hunks: [], additions: 0, deletions: 0 };
      }
      flushHunk();
      const oldStart = Number(hunkMatch[1] ?? '1');
      const newStart = Number(hunkMatch[3] ?? '1');
      currentHunk = {
        header: line,
        oldStart,
        oldLines: Number(hunkMatch[2] ?? '1'),
        newStart,
        newLines: Number(hunkMatch[4] ?? '1'),
        lines: [],
      };
      oldNum = oldStart;
      newNum = newStart;
      continue;
    }

    if (line.startsWith('\\')) {
      // `\ No newline at end of file` — a hunk annotation, not content.
      continue;
    }

    // A leading `+`, `-`, or ` ` line belongs to the active hunk.
    if (current !== null && currentHunk !== null) {
      if (line.startsWith('+')) {
        currentHunk.lines.push({ type: 'add', content: line, newNumber: newNum });
        newNum += 1;
        current.additions += 1;
      } else if (line.startsWith('-')) {
        currentHunk.lines.push({ type: 'del', content: line, oldNumber: oldNum });
        oldNum += 1;
        current.deletions += 1;
      } else if (line.startsWith(' ')) {
        currentHunk.lines.push({
          type: 'context',
          content: line,
          newNumber: newNum,
          oldNumber: oldNum,
        });
        newNum += 1;
        oldNum += 1;
      }
    }
  }
  flushFile();

  // Drop empty/binary-only records so callers only see files with content.
  return files.filter((f) => f.hunks.length > 0);
}

/** Number of added lines across all files in a parsed patch. */
export function countAdditions(files: DiffFile[]): number {
  return files.reduce((sum, f) => sum + f.additions, 0);
}

/** Number of removed lines across all files in a parsed patch. */
export function countDeletions(files: DiffFile[]): number {
  return files.reduce((sum, f) => sum + f.deletions, 0);
}
