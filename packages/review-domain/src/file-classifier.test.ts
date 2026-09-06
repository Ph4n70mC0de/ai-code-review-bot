import { describe, expect, it } from 'vitest';
import { classifyFile } from './file-classifier.js';

describe('classifyFile', () => {
  it('classifies TypeScript source files', () => {
    expect(classifyFile('src/auth/session.ts')).toBe('source');
    expect(classifyFile('src/ui/Button.tsx')).toBe('source');
    expect(classifyFile('lib/parse.py')).toBe('source');
    expect(classifyFile('main.go')).toBe('source');
    expect(classifyFile('Cargo.toml')).not.toBe('source');
  });

  it('classifies test files by naming convention', () => {
    expect(classifyFile('src/auth/session.test.ts')).toBe('test');
    expect(classifyFile('src/auth/session.spec.ts')).toBe('test');
    expect(classifyFile('src/auth/session_test.py')).toBe('test');
    expect(classifyFile('src/__tests__/util.ts')).toBe('test');
    expect(classifyFile('tests/integration/login.test.ts')).toBe('test');
  });

  it('classifies dependency/lock files', () => {
    expect(classifyFile('package.json')).toBe('dependency');
    expect(classifyFile('package-lock.json')).toBe('dependency');
    expect(classifyFile('go.mod')).toBe('dependency');
    expect(classifyFile('Cargo.lock')).toBe('dependency');
    expect(classifyFile('composer.lock')).toBe('dependency');
    expect(classifyFile('requirements.txt')).toBe('dependency');
  });

  it('classifies config files', () => {
    expect(classifyFile('.eslintrc.json')).toBe('config');
    expect(classifyFile('.github/dependabot.yml')).toBe('config');
    expect(classifyFile('terraform/.terraformrc')).toBe('config');
    expect(classifyFile('.env.production')).toBe('config');
    expect(classifyFile('.gitignore')).toBe('config');
  });

  it('classifies docs files', () => {
    expect(classifyFile('README.md')).toBe('docs');
    expect(classifyFile('docs/architecture.rst')).toBe('docs');
    expect(classifyFile('CHANGELOG.txt')).toBe('docs');
  });

  it('returns other for unrecognized extensions', () => {
    expect(classifyFile('data/output.csv')).toBe('other');
    expect(classifyFile('assets/icon.png')).toBe('other');
  });
});
