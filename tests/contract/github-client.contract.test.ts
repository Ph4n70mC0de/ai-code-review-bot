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

  it('creates and updates Check Runs and submits consolidated multi-line PR reviews', async () => {
    const { client, rest } = makeClient();
    const created = await client.createOrUpdateCheckRun({
      installationId: 10,
      owner: 'Ph4n70mC0de',
      repo: 'demo',
      headSha: 'head999888777',
      name: 'AI Code Review',
      status: 'completed',
      conclusion: 'neutral',
      title: '1 finding',
      summary: 'Summary text',
    });
    expect(created.checkRunId).toBe(801);
    expect(rest.checks.create).toHaveBeenCalledTimes(1);

    await client.createOrUpdateCheckRun({
      installationId: 10,
      owner: 'Ph4n70mC0de',
      repo: 'demo',
      headSha: 'head999888777',
      name: 'AI Code Review',
      checkRunId: 801,
      status: 'completed',
      conclusion: 'neutral',
      title: '1 finding',
      summary: 'Updated summary',
    });
    expect(rest.checks.update).toHaveBeenCalledTimes(1);

    const review = await client.createPullRequestReview({
      installationId: 10,
      owner: 'Ph4n70mC0de',
      repo: 'demo',
      pullNumber: 42,
      commitId: 'head999888777',
      body: 'Advisory review',
      event: 'COMMENT',
      comments: [
        {
          path: 'src/auth/verify.ts',
          startLine: 10,
          startSide: 'RIGHT',
          line: 12,
          side: 'RIGHT',
          body: 'Check token expiry',
        },
      ],
    });
    expect(review.reviewId).toBe(901);
    expect(rest.pulls.createReview).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'COMMENT',
        comments: [
          expect.objectContaining({
            start_line: 10,
            start_side: 'RIGHT',
            line: 12,
            side: 'RIGHT',
          }),
        ],
      }),
    );
  });

  it('invalidates cached installation token and retries once on HTTP 401', async () => {
    const invalidate = vi.fn();
    const getToken = vi
      .fn()
      .mockResolvedValueOnce('stale-token')
      .mockResolvedValueOnce('fresh-token');
    const getPull = vi
      .fn()
      .mockRejectedValueOnce({ status: 401, message: 'Bad credentials' })
      .mockResolvedValueOnce({ data: prFixture });

    const client = new OctokitGitHubClient({
      tokenProvider: { getToken, invalidate },
      createOctokit: () => ({
        rest: {
          pulls: { get: getPull, listFiles: vi.fn(), createReview: vi.fn() },
          repos: { getContent: vi.fn() },
          checks: { create: vi.fn(), update: vi.fn() },
        },
      }),
    });

    const snapshot = await client.getPullRequest({
      installationId: 10,
      owner: 'Ph4n70mC0de',
      repo: 'demo',
      pullNumber: 42,
    });
    expect(snapshot.headSha).toBe('head999888777');
    expect(invalidate).toHaveBeenCalledWith(10);
    expect(getToken).toHaveBeenCalledTimes(2);
  });

  it('returns null for 403 too_large file content and maps token-minting HTTP 429 errors cleanly', async () => {
    const tooLargeClient = makeClient({
      repos: {
        getContent: vi.fn().mockRejectedValue({
          status: 403,
          message: 'This API returns blobs up to 1 MB in size. The requested blob is too large.',
          response: { data: { errors: [{ code: 'too_large' }] } },
        }),
      },
    }).client;
    expect(
      await tooLargeClient.getFileContent({
        installationId: 10,
        owner: 'Ph4n70mC0de',
        repo: 'demo',
        path: 'src/huge.ts',
        ref: 'head999888777',
      }),
    ).toBeNull();

    const rateLimitedTokenClient = new OctokitGitHubClient({
      tokenProvider: {
        getToken: vi.fn().mockRejectedValue({
          status: 429,
          message: 'Too Many Requests',
          response: { headers: { 'retry-after': '12' } },
        }),
      },
    });
    await expect(
      rateLimitedTokenClient.getPullRequest({
        installationId: 10,
        owner: 'Ph4n70mC0de',
        repo: 'demo',
        pullNumber: 42,
      }),
    ).rejects.toMatchObject({
      code: 'GITHUB_RATE_LIMITED',
      retryAfterSeconds: 12,
    } satisfies Partial<AppError>);
  });
});
