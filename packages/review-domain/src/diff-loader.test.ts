import { describe, expect, it } from 'vitest';
import { GitHubDiffLoader, InMemoryDataSource } from './diff-loader.js';
import type { ChangedFile, PRMetadata } from './models.js';

const HEAD_SHA = '0f9a4b1e2c3d4e5f60718293a4b5c6d7e8f90a1b';

function metadata(overrides: Partial<PRMetadata> = {}): PRMetadata {
  return {
    number: 12,
    title: 'Add login validation',
    body: 'Validates user input on the login form.',
    draft: false,
    baseSha: '1111111111111111111111111111111111111111',
    baseRef: 'main',
    headSha: HEAD_SHA,
    headRef: 'feature/login-validation',
    ...overrides,
  };
}

function changedFiles(): ChangedFile[] {
  return [
    {
      filename: 'src/auth/login.ts',
      status: 'modified',
      additions: 15,
      deletions: 3,
      changes: 18,
      patch:
        '@@ -10,5 +10,8 @@ const validate = (input) => {\n+  if (!input) return false;\n+  return input.length > 0;',
    },
    {
      filename: 'src/auth/login.test.ts',
      status: 'modified',
      additions: 10,
      deletions: 2,
      changes: 12,
      patch: "@@ -5,3 +5,5 @@ describe('login', () => {",
    },
  ];
}

function seededSource(): InMemoryDataSource {
  const source = new InMemoryDataSource();
  source.setMetadata(12, metadata());
  source.setChangedFiles(12, changedFiles());
  return source;
}

describe('GitHubDiffLoader', () => {
  it('loads a PR diff from the data source', async () => {
    const loader = new GitHubDiffLoader(seededSource());

    const diff = await loader.load('octocat/hello-world', 98765, 12, HEAD_SHA);

    expect(diff.repositoryFullName).toBe('octocat/hello-world');
    expect(diff.repositoryId).toBe(98765);
    expect(diff.pullRequestNumber).toBe(12);
    expect(diff.title).toBe('Add login validation');
    expect(diff.description).toBe('Validates user input on the login form.');
    expect(diff.baseSha).toBe(metadata().baseSha);
    expect(diff.headSha).toBe(HEAD_SHA);
    expect(diff.changedFiles).toHaveLength(2);
    expect(diff.changedFiles[0]?.filename).toBe('src/auth/login.ts');
  });

  it('throws on an invalid repositoryFullName', async () => {
    const loader = new GitHubDiffLoader(seededSource());

    await expect(loader.load('no-owner', 1, 12, HEAD_SHA)).rejects.toThrow(
      'invalid repositoryFullName',
    );
  });

  it('rejects when the head SHA does not match', async () => {
    const loader = new GitHubDiffLoader(seededSource());

    await expect(
      loader.load('octocat/hello-world', 98765, 12, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'),
    ).rejects.toThrow('head SHA mismatch');
  });

  it('propagates errors from the data source', async () => {
    const source = new InMemoryDataSource();
    source.setMetadata(12, metadata());
    // No changed files seeded — should throw.
    const loader = new GitHubDiffLoader(source);

    await expect(loader.load('octocat/hello-world', 98765, 12, HEAD_SHA)).rejects.toThrow(
      'no changed files',
    );
  });
});
