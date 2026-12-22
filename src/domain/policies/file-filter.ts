import type { SupportedLanguage } from '../../shared/config.js';

export type SkippedFileReason =
  | 'unsafe_path'
  | 'secret_bearing_path'
  | 'deleted_file'
  | 'missing_patch_or_binary'
  | 'excluded_by_config'
  | 'lockfile_or_vendor'
  | 'generated_or_minified'
  | 'unsupported_language'
  | 'patch_too_large'
  | 'budget_exceeded';

export interface FileFilterPolicy {
  readonly maxPatchBytes: number;
  readonly excludedPathPrefixes: readonly string[];
  readonly supportedLanguages: readonly SupportedLanguage[];
}

export const DEFAULT_FILE_FILTER_POLICY: FileFilterPolicy = {
  maxPatchBytes: 100_000,
  excludedPathPrefixes: [],
  supportedLanguages: ['typescript', 'javascript', 'python'],
};

export interface FileCandidateInput {
  readonly filename: string;
  readonly status:
    'added' | 'modified' | 'removed' | 'renamed' | 'copied' | 'changed' | 'unchanged';
  readonly additions: number;
  readonly deletions: number;
  readonly patch?: string | undefined;
}

export type FileEvaluationResult =
  | {
      readonly eligible: true;
      readonly language: SupportedLanguage;
      readonly priorityScore: number;
    }
  | {
      readonly eligible: false;
      readonly reason: SkippedFileReason;
    };

const LOCKFILE_NAMES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'poetry.lock',
  'pipfile.lock',
  'uv.lock',
  'composer.lock',
  'cargo.lock',
  'go.sum',
]);

const VENDOR_OR_BUILD_PREFIXES = [
  'node_modules/',
  'vendor/',
  'dist/',
  'build/',
  'coverage/',
  '.next/',
  '.nuxt/',
  'cdk.out/',
  '__pycache__/',
  '.venv/',
  'venv/',
];

const BINARY_EXTENSIONS = [
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.ico',
  '.svg',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.wasm',
];

const SECRET_TEMPLATE_ALLOWLIST = new Set(['.env.example', '.env.sample', '.env.template']);

const SECURITY_PRIORITY_PATTERNS: readonly RegExp[] = [
  /(^|\/)(auth|oauth|session|jwt|token|security|crypto|secret|credential|permission|rbac|acl|policy|middleware|webhook|sql|query|db|exec|command)/i,
];

/**
 * Rejects absolute paths, null bytes, or directory traversal segments (`..`).
 */
export function isUnsafeRepositoryPath(filePath: string): boolean {
  if (filePath.length === 0 || /[\0\r\n]/.test(filePath)) {
    return true;
  }
  const normalized = filePath.replace(/\\/g, '/');
  if (normalized.startsWith('/') || /^[A-Za-z]:/.test(normalized)) {
    return true;
  }
  const segments = normalized.split('/');
  return segments.some((seg) => seg.length === 0 || seg === '..' || seg === '.');
}

/**
 * Identifies secret-bearing file paths that must never have their contents fetched or transmitted to an LLM.
 */
export function isSecretBearingPath(filePath: string): boolean {
  const normalized = filePath.replace(/\\/g, '/').toLowerCase();
  const baseName = normalized.split('/').pop() ?? normalized;

  if (SECRET_TEMPLATE_ALLOWLIST.has(baseName)) {
    return false;
  }

  if (baseName === '.env' || baseName.startsWith('.env.')) {
    return true;
  }

  if (
    baseName.endsWith('.pem') ||
    baseName.endsWith('.key') ||
    baseName.endsWith('.p8') ||
    baseName.endsWith('.p12') ||
    baseName.endsWith('.pfx') ||
    baseName.endsWith('.jks')
  ) {
    return true;
  }

  if (
    baseName === '.envrc' ||
    baseName === '.npmrc' ||
    baseName === '.pypirc' ||
    baseName === '.netrc' ||
    baseName === 'id_rsa' ||
    baseName === 'id_ed25519' ||
    baseName === 'id_ecdsa' ||
    baseName === 'id_dsa' ||
    baseName === 'credentials.json' ||
    baseName === 'secrets.json' ||
    baseName === 'service-account.json'
  ) {
    return true;
  }

  return false;
}

/**
 * Detects MVP supported language (`typescript`, `javascript`, or `python`) from file path.
 */
export function detectLanguage(filePath: string): SupportedLanguage | null {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.d.ts') || lower.endsWith('.d.mts') || lower.endsWith('.d.cts')) {
    return null;
  }
  if (
    lower.endsWith('.ts') ||
    lower.endsWith('.tsx') ||
    lower.endsWith('.mts') ||
    lower.endsWith('.cts')
  ) {
    return 'typescript';
  }
  if (
    lower.endsWith('.js') ||
    lower.endsWith('.jsx') ||
    lower.endsWith('.mjs') ||
    lower.endsWith('.cjs')
  ) {
    return 'javascript';
  }
  if (lower.endsWith('.py') || lower.endsWith('.pyi')) {
    return 'python';
  }
  return null;
}

function isLockfileOrVendorPath(normalizedPath: string): boolean {
  const lower = normalizedPath.toLowerCase();
  const baseName = lower.split('/').pop() ?? lower;
  if (LOCKFILE_NAMES.has(baseName)) {
    return true;
  }
  return VENDOR_OR_BUILD_PREFIXES.some(
    (prefix) => lower.startsWith(prefix) || lower.includes(`/${prefix}`),
  );
}

function isBinaryPath(normalizedPath: string): boolean {
  const lower = normalizedPath.toLowerCase();
  return BINARY_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function isGeneratedOrMinifiedPath(normalizedPath: string): boolean {
  const lower = normalizedPath.toLowerCase();
  return (
    lower.endsWith('.min.js') ||
    lower.endsWith('.min.css') ||
    lower.endsWith('.bundle.js') ||
    lower.endsWith('.map') ||
    lower.includes('.generated.') ||
    lower.includes('.pb.') ||
    lower.endsWith('.g.ts')
  );
}

function matchesExcludedPrefix(normalizedPath: string, rawPrefix: string): boolean {
  let prefix = rawPrefix.replace(/\\/g, '/').trim();
  while (prefix.startsWith('./')) {
    prefix = prefix.slice(2);
  }
  prefix = prefix.replace(/^\/+|\/+$/g, '');
  if (prefix.length === 0) {
    return false;
  }
  return normalizedPath === prefix || normalizedPath.startsWith(`${prefix}/`);
}

function computePriorityScore(file: FileCandidateInput): number {
  let score = 10;
  for (const pattern of SECURITY_PRIORITY_PATTERNS) {
    if (pattern.test(file.filename)) {
      score += 50;
    }
  }
  const churn = Math.min(40, file.additions + file.deletions);
  return score + Math.floor(churn / 2);
}

/**
 * Evaluates whether a changed PR file is eligible for static + AI review or should be skipped with a reason.
 */
export function evaluateChangedFile(
  file: FileCandidateInput,
  policy: FileFilterPolicy = DEFAULT_FILE_FILTER_POLICY,
): FileEvaluationResult {
  if (isUnsafeRepositoryPath(file.filename)) {
    return { eligible: false, reason: 'unsafe_path' };
  }

  if (isSecretBearingPath(file.filename)) {
    return { eligible: false, reason: 'secret_bearing_path' };
  }

  if (file.status === 'removed') {
    return { eligible: false, reason: 'deleted_file' };
  }

  const normalized = file.filename.replace(/\\/g, '/');
  if (policy.excludedPathPrefixes.some((prefix) => matchesExcludedPrefix(normalized, prefix))) {
    return { eligible: false, reason: 'excluded_by_config' };
  }

  if (isBinaryPath(normalized)) {
    return { eligible: false, reason: 'missing_patch_or_binary' };
  }

  if (isGeneratedOrMinifiedPath(normalized)) {
    return { eligible: false, reason: 'generated_or_minified' };
  }

  if (isLockfileOrVendorPath(normalized)) {
    return { eligible: false, reason: 'lockfile_or_vendor' };
  }

  if (!file.patch || file.patch.trim().length === 0) {
    return { eligible: false, reason: 'missing_patch_or_binary' };
  }

  if (Buffer.byteLength(file.patch, 'utf8') > policy.maxPatchBytes) {
    return { eligible: false, reason: 'patch_too_large' };
  }

  const language = detectLanguage(normalized);
  if (!language || !policy.supportedLanguages.includes(language)) {
    return { eligible: false, reason: 'unsupported_language' };
  }

  return {
    eligible: true,
    language,
    priorityScore: computePriorityScore(file),
  };
}
