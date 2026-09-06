import type { ChangedFile } from '@acrb/review-domain';

/** A line added to a file, with its 1-based line number in the new revision. */
export interface AddedLine {
  lineNumber: number;
  content: string;
  /** True when the line was added, not just context. */
  added: boolean;
}

/**
 * Parses a unified-diff patch and returns every line tagged with its 1-based
 * line number in the new (post-change) file. Context lines and additions are
 * both returned; deletions are excluded because they do not exist in the new
 * revision.
 */
export function parsePatch(patch: string): AddedLine[] {
  const lines: AddedLine[] = [];
  let currentLine = 0;
  let inHunk = false;

  for (const raw of patch.split('\n')) {
    if (raw.startsWith('@@')) {
      const match = raw.match(/\+([0-9]+)(?:,([0-9]+))?/);
      if (match) {
        currentLine = Number(match[1]) - 1;
      }
      inHunk = true;
      continue;
    }

    if (!inHunk) continue;

    if (raw.startsWith('+')) {
      currentLine += 1;
      lines.push({ lineNumber: currentLine, content: raw.slice(1), added: true });
    } else if (raw.startsWith(' ')) {
      currentLine += 1;
      lines.push({ lineNumber: currentLine, content: raw.slice(1), added: false });
    } else if (raw.startsWith('-')) {
      // Deletion: does not advance the new-file line counter.
    } else if (raw.startsWith('\\')) {
      // "\ No newline at end of file" marker — skip.
    } else if (raw === '') {
      // Truly empty line — an artifact of trailing newlines or \n\n in the
      // patch string. Real empty context lines are represented as a single
      // space in unified diffs, so they arrive as ' ' not ''.
      continue;
    }
  }

  return lines;
}

/** Convenience: parse all patches in a set of changed files. */
export function parseAllPatches(changedFiles: readonly ChangedFile[]): Map<string, AddedLine[]> {
  const result = new Map<string, AddedLine[]>();
  for (const file of changedFiles) {
    if (file.patch) {
      result.set(file.filename, parsePatch(file.patch));
    }
  }
  return result;
}
