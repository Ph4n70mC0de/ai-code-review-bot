import type { FileType } from './models.js';

const TEST_PATTERNS: ReadonlyArray<RegExp> = [/\.test\./, /\.spec\./, /_test\./, /__tests__/];

const CONFIG_PATTERNS: ReadonlyArray<RegExp> = [
  /^\.github\//,
  /\.ya?ml$/,
  /\.toml$/,
  /\.ini$/,
  /\.env/,
  /\.editorconfig/,
  /\.prettierrc/,
  /\.eslintrc/,
  /\.gitignore/,
  /\.dockerignore/,
  /\.terraformrc/,
  /\.nvmrc/,
  /\.gitattributes/,
];

const DEPENDENCY_FILENAMES = new Set([
  'package.json',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'composer.lock',
  'gemfile.lock',
  'go.mod',
  'go.sum',
  'cargo.lock',
  'pom.xml',
  'build.gradle',
  'build.gradle.kts',
  'requirements.txt',
  'pipfile',
  'pyproject.toml',
]);

const DOCS_EXTENSIONS: ReadonlyArray<string> = ['.md', '.rst', '.adoc', '.txt'];
const SOURCE_EXTENSIONS: ReadonlyArray<string> = [
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.cjs',
  '.mjs',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.c',
  '.cpp',
  '.cc',
  '.h',
  '.hpp',
  '.cs',
  '.rb',
  '.php',
  '.swift',
  '.kt',
  '.kts',
  '.scala',
  '.lua',
  '.sh',
  '.bash',
];

/**
 * Classifies a file by its path into one of the `FileType` buckets. This is a
 * best-effort heuristic — the AI engine can refine classifications later using
 * actual file content.
 */
export function classifyFile(filePath: string): FileType {
  const lower = filePath.toLowerCase();
  const baseName = lower.slice(lower.lastIndexOf('/') + 1);

  if (DEPENDENCY_FILENAMES.has(baseName)) {
    return 'dependency';
  }

  for (const pattern of TEST_PATTERNS) {
    if (pattern.test(filePath)) return 'test';
  }

  if (CONFIG_PATTERNS.some((p) => p.test(filePath))) return 'config';

  if (DOCS_EXTENSIONS.some((ext) => lower.endsWith(ext))) return 'docs';

  if (baseName.includes('.')) {
    const ext = baseName.slice(baseName.lastIndexOf('.'));
    if (SOURCE_EXTENSIONS.includes(ext)) return 'source';
  }

  return 'other';
}
