import { describe, expect, it } from 'vitest';
import { ContextBuilder } from './context-builder.js';
import { InMemoryDataSource } from './diff-loader.js';
import type { ChangedFile, PRMetadata, PullRequestDiff } from './models.js';

const HEAD_SHA = '0f9a4b1e2c3d4e5f60718293a4b5c6d7e8f90a1b';

function metadata(overrides: Partial<PRMetadata> = {}): PRMetadata {
  return {
    number: 12,
    title: 'Refactor auth module',
    body: null,
    draft: false,
    baseSha: '1'.repeat(40),
    baseRef: 'main',
    headSha: HEAD_SHA,
    headRef: 'feature/auth',
    ...overrides,
  };
}

function makeDiff(
  changedFiles: ChangedFile[],
  overrides: Partial<PullRequestDiff> = {},
): PullRequestDiff {
  return {
    repositoryFullName: 'octocat/hello-world',
    repositoryId: 98765,
    pullRequestNumber: 12,
    title: 'Refactor auth module',
    description: null,
    baseSha: '1'.repeat(40),
    headSha: HEAD_SHA,
    baseRef: 'main',
    headRef: 'feature/auth',
    draft: false,
    changedFiles,
    ...overrides,
  };
}

function sourceWithContents(
  changedFiles: ChangedFile[],
  files: Record<string, string>,
): InMemoryDataSource {
  const source = new InMemoryDataSource();
  source.setMetadata(12, metadata());
  source.setChangedFiles(12, changedFiles);
  for (const [filePath, content] of Object.entries(files)) {
    source.setFileContent('octocat', 'hello-world', filePath, HEAD_SHA, content);
  }
  return source;
}

describe('ContextBuilder', () => {
  it('includes all changed files with their content', async () => {
    const source = sourceWithContents(
      [
        {
          filename: 'src/auth/login.ts',
          status: 'modified',
          additions: 1,
          deletions: 1,
          changes: 2,
          patch: '@@ diff @@',
        },
      ],
      { 'src/auth/login.ts': 'export function login() { return true; }' },
    );

    const builder = new ContextBuilder(source);
    const ctx = await builder.build(
      makeDiff([
        {
          filename: 'src/auth/login.ts',
          status: 'modified',
          additions: 1,
          deletions: 1,
          changes: 2,
          patch: '@@ diff @@',
        },
      ]),
    );

    const login = ctx.files.find((f) => f.path === 'src/auth/login.ts');
    expect(login).toBeDefined();
    expect(login?.content).toBe('export function login() { return true; }');
    expect(login?.patch).toBe('@@ diff @@');
    expect(login?.fileType).toBe('source');
    expect(login?.relevanceScore).toBe(1.0);
  });

  it('discovers sibling test files in full mode', async () => {
    const source = sourceWithContents(
      [
        {
          filename: 'src/auth/login.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: '@@ diff @@',
        },
      ],
      {
        'src/auth/login.ts': 'export function login() { return true; }',
        'src/auth/login.test.ts': 'test("login", () => {});',
      },
    );

    const builder = new ContextBuilder(source);
    const ctx = await builder.build(
      makeDiff([
        {
          filename: 'src/auth/login.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: '@@ diff @@',
        },
      ]),
      { reviewMode: 'full' },
    );

    expect(ctx.files.find((f) => f.path === 'src/auth/login.test.ts')).toBeDefined();
  });

  it('does not discover related files in delta mode', async () => {
    const source = sourceWithContents(
      [
        {
          filename: 'src/auth/login.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: '@@ diff @@',
        },
      ],
      { 'src/auth/login.ts': 'export function login() { return true; }' },
    );

    const builder = new ContextBuilder(source);
    const ctx = await builder.build(
      makeDiff([
        {
          filename: 'src/auth/login.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: '@@ diff @@',
        },
      ]),
      { reviewMode: 'delta' },
    );

    expect(ctx.files).toHaveLength(1);
    expect(ctx.files[0]?.path).toBe('src/auth/login.ts');
  });

  it('does not fetch file contents in changed-only mode', async () => {
    const source = sourceWithContents(
      [
        {
          filename: 'src/auth/login.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: '@@ -1,3 +1,4 @@',
        },
      ],
      { 'src/auth/login.ts': 'export function login() { return true; }' },
    );

    const builder = new ContextBuilder(source);
    const ctx = await builder.build(
      makeDiff([
        {
          filename: 'src/auth/login.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          changes: 1,
          patch: '@@ -1,3 +1,4 @@',
        },
      ]),
      { reviewMode: 'changed-only' },
    );

    expect(ctx.files[0]?.content).toBeNull();
    expect(ctx.files[0]?.patch).toBe('@@ -1,3 +1,4 @@');
  });

  it('excludes files matching excludePaths', async () => {
    const changed: ChangedFile[] = [
      {
        filename: 'src/auth/login.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: '@@ diff @@',
      },
      {
        filename: 'docs/api.md',
        status: 'modified',
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: '@@ diff @@',
      },
    ];
    const source = sourceWithContents(changed, {
      'src/auth/login.ts': 'export function login() { return true; }',
      'docs/api.md': '# API docs',
    });

    const builder = new ContextBuilder(source);
    const ctx = await builder.build(makeDiff(changed), {
      excludePaths: ['docs/**'],
    });

    expect(ctx.files.find((f) => f.path === 'docs/api.md')).toBeUndefined();
    expect(ctx.files.find((f) => f.path === 'src/auth/login.ts')).toBeDefined();
  });

  it('truncates and reports when exceeding the token budget', async () => {
    const largeContent = 'x'.repeat(1000);
    const changed: ChangedFile[] = [
      {
        filename: 'src/a.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: '@@ diff @@',
      },
      {
        filename: 'src/b.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: '@@ diff @@',
      },
    ];
    const source = sourceWithContents(changed, {
      'src/a.ts': largeContent,
      'src/b.ts': largeContent,
    });

    const builder = new ContextBuilder(source);
    const ctx = await builder.build(makeDiff(changed), { maxTokens: 300 });

    expect(ctx.truncated).toBe(true);
    expect(ctx.truncatedReason).toBeDefined();
    // 250 tokens per file (1000 / 4), 300 budget → first file fits, second dropped.
    expect(ctx.files).toHaveLength(1);
    expect(ctx.files[0]?.path).toBe('src/a.ts');
  });

  it('sorts files by relevance descending', async () => {
    const changed: ChangedFile[] = [
      {
        filename: 'src/index.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: '@@ diff @@',
      },
      {
        filename: 'README.md',
        status: 'modified',
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: '@@ diff @@',
      },
      {
        filename: 'package.json',
        status: 'modified',
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: '@@ diff @@',
      },
    ];
    const source = sourceWithContents(changed, {
      'src/index.ts': 'code',
      'README.md': 'docs',
      'package.json': '{}',
    });

    const builder = new ContextBuilder(source);
    const ctx = await builder.build(makeDiff(changed));

    const scores = ctx.files.map((f) => f.relevanceScore);
    expect(scores[0]).toBeGreaterThanOrEqual(scores[1] ?? 0);
    expect(scores[1] ?? 0).toBeGreaterThanOrEqual(scores[2] ?? 0);
    expect(ctx.files[0]?.fileType).toBe('source');
    expect(ctx.files[1]?.fileType).toBe('dependency');
    expect(ctx.files[2]?.fileType).toBe('docs');
  });

  it('includes explicitly requested paths in delta mode', async () => {
    const changed: ChangedFile[] = [
      {
        filename: 'src/auth/login.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: '@@ diff @@',
      },
    ];
    const source = sourceWithContents(changed, {
      'src/auth/login.ts': 'export function login() { return true; }',
      'src/config.ts': 'export const config = {};',
    });

    const builder = new ContextBuilder(source);
    const ctx = await builder.build(makeDiff(changed), {
      reviewMode: 'delta',
      includePaths: ['src/config.ts'],
    });

    expect(ctx.files.find((f) => f.path === 'src/config.ts')).toBeDefined();
    expect(ctx.files[0]?.relevanceScore).toBe(1.0);
  });

  it('skips files that cannot be fetched', async () => {
    const changed: ChangedFile[] = [
      {
        filename: 'src/auth/login.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: '@@ diff @@',
      },
    ];
    const source = new InMemoryDataSource();
    source.setMetadata(12, metadata());
    source.setChangedFiles(12, changed);
    // No content seeded for src/auth/login.ts

    const builder = new ContextBuilder(source);
    const ctx = await builder.build(makeDiff(changed));

    const login = ctx.files.find((f) => f.path === 'src/auth/login.ts');
    expect(login).toBeDefined();
    expect(login?.content).toBeNull();
  });
});
