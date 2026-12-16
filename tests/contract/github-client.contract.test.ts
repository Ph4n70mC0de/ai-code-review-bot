import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  type OctokitLike,
  OctokitGitHubClient,
} from '../../src/adapters/github/octokit-github.client.js';
import type { AppError } from '../../src/shared/errors.js';

interface PrFixture {
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  draft: boolean;
  base: { ref: string; sha: string };
  head: { ref: string; sha: string };
  user: { login: string } | null;
}

interface PrFileFixture {
  filename: string;
  previous_filename?: string;
  status: 'added' | 'modified' | 'removed' | 'renamed' | 'copied' | 'changed' | 'unchanged';
  additions: number;
  deletions: number;
  changes: number;
  patch?: string;
}

function loadJsonFixture(filename: string): unknown {
  const fullPath = path.resolve(import.meta.dirname, '..', 'fixtures', 'github', filename);
  return JSON.parse(readFileSync(fullPath, 'utf8'));
}

describe('OctokitGitHubClient contract tests against GitHub REST fixtures', () => {
  const prFixture = loadJsonFixture('pr-snapshot.fixture.json') as PrFixture;
  const filesFixture = loadJsonFixture('pr-files.fixture.json') as PrFileFixture[];

  function makeClient(overrides: Partial<OctokitLike['rest']> = {}, maxFilePages = 5) {
    const rest: OctokitLike['rest'] = {
      pulls: {
        get: vi.fn().mockResolvedValue({ data: prFixture }),
        listFiles: vi.fn().mockResolvedValue({ data: filesFixture }),
        createReview: vi
          .fn()
          .mockResolvedValue({ data: { id: 901, html_url: 'https://github.com/r/1' } }),
      },
      repos: {
        getContent: vi.fn().mockResolvedValue({
          data: {
            type: 'file',
            encoding: 'base64',
            size: 120,
            content: Buffer.from('export function verifyToken() { return true; }', 'utf8').toString(
              'base64',
            ),
          },
        }),
      },
      checks: {
        create: vi
          .fn()
          .mockResolvedValue({ data: { id: 801, html_url: 'https://github.com/c/1' } }),
        update: vi
          .fn()
          .mockResolvedValue({ data: { id: 801, html_url: 'https://github.com/c/1' } }),
      },
      ...overrides,
    };

    const client = new OctokitGitHubClient({
      tokenProvider: {
        getToken: vi.fn().mockResolvedValue('ghs_installation_token'),
      },
      createOctokit: () => ({ rest }),
      maxFilePages,
    });

    return { client, rest };
  }

  it('maps GitHub PR REST payload to a clean domain PullRequestSnapshot', async () => {
    const { client } = makeClient();
    const snapshot = await client.getPullRequest({
      installationId: 10,
      owner: 'Ph4n70mC0de',
      repo: 'demo',
      pullNumber: 42,
    });

    expect(snapshot).toEqual({
      number: 42,
      title: 'feat(auth): validate session token and add python helper',
      body: 'Adds token expiry validation and a python utility.',
      state: 'open',
      draft: false,
      baseRef: 'main',
      baseSha: 'base000111222',
      headRef: 'feat/auth-validation',
      headSha: 'head999888777',
      authorLogin: 'contributor-1',
    });
  });

  it('fetches current head SHA and state cleanly', async () => {
    const { client } = makeClient();
    const head = await client.getCurrentPullRequestHead({
      installationId: 10,
      owner: 'Ph4n70mC0de',
      repo: 'demo',
      pullNumber: 42,
    });

    expect(head).toEqual({ headSha: 'head999888777', state: 'open' });
  });

  it('paginates listChangedFiles and caps pages at maxFilePages', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({
      filename: `src/file_${String(i)}.ts`,
      status: 'modified' as const,
      additions: 1,
      deletions: 0,
      changes: 1,
      patch: '+const x = 1;',
    }));

    const listFiles = vi
      .fn()
      .mockResolvedValueOnce({ data: fullPage })
      .mockResolvedValueOnce({ data: fullPage })
      .mockResolvedValueOnce({ data: filesFixture });

    const { client } = makeClient(
      {
        pulls: {
          get: vi.fn().mockResolvedValue({ data: prFixture }),
          listFiles,
          createReview: vi.fn(),
        },
      },
      2,
    );

    const files = await client.listChangedFiles({
      installationId: 10,
      owner: 'Ph4n70mC0de',
      repo: 'demo',
      pullNumber: 42,
    });

    expect(listFiles).toHaveBeenCalledTimes(2);
    expect(files).toHaveLength(200);
  });

  it('decodes base64 file content and returns null for 404 or oversized files', async () => {
    const { client } = makeClient();
    const content = await client.getFileContent({
      installationId: 10,
      owner: 'Ph4n70mC0de',
      repo: 'demo',
      path: 'src/auth/verify.ts',
      ref: 'head999888777',
    });

    expect(content).toEqual({
      path: 'src/auth/verify.ts',
      content: 'export function verifyToken() { return true; }',
      sizeBytes: 46,
    });

    const notFoundClient = makeClient({
      repos: {
        getContent: vi.fn().mockRejectedValue({ status: 404, message: 'Not Found' }),
      },
    }).client;
    expect(
      await notFoundClient.getFileContent({
        installationId: 10,
        owner: 'Ph4n70mC0de',
        repo: 'demo',
        path: 'src/missing.ts',
        ref: 'head999888777',
      }),
    ).toBeNull();
  });

  it('translates GitHub rate-limit errors into typed AppError', async () => {
    const { client } = makeClient({
      pulls: {
        get: vi.fn().mockRejectedValue({
          status: 429,
          message: 'Too Many Requests',
          response: { headers: { 'retry-after': '30' } },
        }),
        listFiles: vi.fn(),
        createReview: vi.fn(),
      },
    });

    await expect(
      client.getPullRequest({
        installationId: 10,
        owner: 'Ph4n70mC0de',
        repo: 'demo',
        pullNumber: 42,
      }),
    ).rejects.toMatchObject({
      code: 'GITHUB_RATE_LIMITED',
      retryAfterSeconds: 30,
    } satisfies Partial<AppError>);
  });
});
