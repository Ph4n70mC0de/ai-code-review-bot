/** Checks whether a path matches any glob in the list. Supports `**` and `*`. */
export function matchesGlob(path: string, patterns: readonly string[]): boolean {
  for (const pattern of patterns) {
    if (globToRegex(pattern).test(path)) return true;
  }
  return false;
}

/**
 * Converts a glob pattern to a RegExp.
 *
 * Semantics:
 * - Double-star followed by a slash matches zero or more directory segments
 *   (e.g. `src` + double-star + slash + `*.ts` matches both `src/x.ts`
 *   and `src/a/b/x.ts`).
 * - Bare double-star matches any characters including slash separators.
 * - Single star matches within one path segment only (no slash).
 */
function globToRegex(glob: string): RegExp {
  let regex = '^';
  let i = 0;

  while (i < glob.length) {
    const char = glob[i]!;
    const next = glob[i + 1];

    if (char === '*' && next === '*') {
      if (glob[i + 2] === '/') {
        regex += '(?:.*/)?';
        i += 3;
      } else {
        regex += '.*';
        i += 2;
      }
    } else if (char === '*') {
      regex += '[^/]*';
      i += 1;
    } else if ('.+^${}()|[]\\'.includes(char)) {
      regex += '\\' + char;
      i += 1;
    } else {
      regex += char;
      i += 1;
    }
  }

  regex += '$';
  return new RegExp(regex);
}

export { globToRegex };
