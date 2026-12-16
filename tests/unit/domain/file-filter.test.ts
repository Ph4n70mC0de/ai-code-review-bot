import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FILE_FILTER_POLICY,
  detectLanguage,
  evaluateChangedFile,
  isSecretBearingPath,
  isUnsafeRepositoryPath,
} from '../../../src/domain/policies/file-filter.js';

describe('file filter, language detection, and secret path policy', () => {
  it('detects TypeScript, JavaScript, and Python files and rejects unsupported extensions', () => {
    expect(detectLanguage('src/index.ts')).toBe('typescript');
    expect(detectLanguage('src/App.tsx')).toBe('typescript');
    expect(detectLanguage('src/esm.mts')).toBe('typescript');
    expect(detectLanguage('src/cjs.cts')).toBe('typescript');
    expect(detectLanguage('src/util.js')).toBe('javascript');
    expect(detectLanguage('src/view.jsx')).toBe('javascript');
    expect(detectLanguage('src/mod.mjs')).toBe('javascript');
    expect(detectLanguage('src/cfg.cjs')).toBe('javascript');
    expect(detectLanguage('app/main.py')).toBe('python');
    expect(detectLanguage('app/stubs.pyi')).toBe('python');

    expect(detectLanguage('cmd/main.go')).toBeNull();
    expect(detectLanguage('README.md')).toBeNull();
    expect(detectLanguage('src/types.d.ts')).toBeNull();
  });

  it('flags secret-bearing files while permitting safe template examples', () => {
    expect(isSecretBearingPath('.env')).toBe(true);
    expect(isSecretBearingPath('config/.env.production')).toBe(true);
    expect(isSecretBearingPath('certs/server.pem')).toBe(true);
    expect(isSecretBearingPath('certs/private.key')).toBe(true);
    expect(isSecretBearingPath('.ssh/id_rsa')).toBe(true);
    expect(isSecretBearingPath('.npmrc')).toBe(true);
    expect(isSecretBearingPath('secrets/credentials.json')).toBe(true);

    expect(isSecretBearingPath('.env.example')).toBe(false);
    expect(isSecretBearingPath('.env.template')).toBe(false);
    expect(isSecretBearingPath('src/auth/verify.ts')).toBe(false);
  });

  it('detects path traversal and unsafe repository paths', () => {
    expect(isUnsafeRepositoryPath('../etc/passwd')).toBe(true);
    expect(isUnsafeRepositoryPath('/etc/passwd')).toBe(true);
    expect(isUnsafeRepositoryPath('src/../../secret.ts')).toBe(true);
    expect(isUnsafeRepositoryPath('src/bad\0file.ts')).toBe(true);
    expect(isUnsafeRepositoryPath('src/auth/verify.ts')).toBe(false);
  });

  it('evaluates changed files against exclusions, size limits, and security priority', () => {
    const authResult = evaluateChangedFile({
      filename: 'src/auth/token.ts',
      status: 'modified',
      additions: 5,
      deletions: 1,
      patch: '@@ -1,1 +1,2 @@\n+const x = 1;',
    });
    expect(authResult.eligible).toBe(true);
    if (authResult.eligible) {
      expect(authResult.language).toBe('typescript');
      expect(authResult.priorityScore).toBeGreaterThan(10);
    }

    const normalResult = evaluateChangedFile({
      filename: 'src/utils/format.ts',
      status: 'modified',
      additions: 5,
      deletions: 1,
      patch: '@@ -1,1 +1,2 @@\n+const x = 1;',
    });
    expect(normalResult.eligible).toBe(true);
    if (authResult.eligible && normalResult.eligible) {
      expect(authResult.priorityScore).toBeGreaterThan(normalResult.priorityScore);
    }

    expect(
      evaluateChangedFile({
        filename: '.env.local',
        status: 'added',
        additions: 1,
        deletions: 0,
        patch: '+SECRET=1',
      }),
    ).toEqual({ eligible: false, reason: 'secret_bearing_path' });

    expect(
      evaluateChangedFile({
        filename: 'src/old.ts',
        status: 'removed',
        additions: 0,
        deletions: 10,
      }),
    ).toEqual({ eligible: false, reason: 'deleted_file' });

    expect(
      evaluateChangedFile({
        filename: 'assets/image.png',
        status: 'added',
        additions: 0,
        deletions: 0,
      }),
    ).toEqual({ eligible: false, reason: 'missing_patch_or_binary' });

    expect(
      evaluateChangedFile({
        filename: 'package-lock.json',
        status: 'modified',
        additions: 10,
        deletions: 10,
        patch: '@@ -1 +1 @@',
      }),
    ).toEqual({ eligible: false, reason: 'lockfile_or_vendor' });

    expect(
      evaluateChangedFile({
        filename: 'dist/bundle.min.js',
        status: 'modified',
        additions: 1,
        deletions: 1,
        patch: '@@ -1 +1 @@',
      }),
    ).toEqual({ eligible: false, reason: 'generated_or_minified' });

    expect(
      evaluateChangedFile({
        filename: 'src/huge.ts',
        status: 'modified',
        additions: 500,
        deletions: 0,
        patch: 'x'.repeat(DEFAULT_FILE_FILTER_POLICY.maxPatchBytes + 1),
      }),
    ).toEqual({ eligible: false, reason: 'patch_too_large' });

    expect(
      evaluateChangedFile(
        {
          filename: 'src/ignored/demo.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          patch: '+a',
        },
        {
          ...DEFAULT_FILE_FILTER_POLICY,
          excludedPathPrefixes: ['src/ignored/'],
        },
      ),
    ).toEqual({ eligible: false, reason: 'excluded_by_config' });
  });
});
