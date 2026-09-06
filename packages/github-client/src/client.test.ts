import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { GitHubClient, type FetchLike } from './client.js';
import { AppAuthError, NotFoundError, RateLimitError, ValidationError } from './errors.js';

const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

interface MockResponse {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

function fetchMock(responses: MockResponse[]): {
  fetchImpl: FetchLike;
  calls: { url: string; method: string; headers: Record<string, string> }[];
} {
  const calls: { url: string; method: string; headers: Record<string, string> }[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers });
    const response = responses.shift();
    if (response === undefined) {
      throw new Error('unexpected extra fetch call');
    }
    return {
      status: response.status,
      headers: { get: (name: string) => response.headers?.[name.toLowerCase()] ?? null },
      text: async () => JSON.stringify(response.body ?? {}),
    };
  };
  return { fetchImpl, calls };
}

function clientWith(fetchImpl: FetchLike): GitHubClient {
  return new GitHubClient({
    appId: '12345',
    privateKey: privateKeyPem,
    installationId: 421,
    apiBaseUrl: 'https://api.github.test',
    fetchImpl,
  });
}

const tokenResponse = (token = 'ghs_token1'): MockResponse => ({
  status: 201,
  body: { token, expires_at: new Date(Date.now() + 3600_000).toISOString() },
});

describe('GitHubClient', () => {
  it('exchanges the app JWT for an installation token and calls the API', async () => {
    const { fetchImpl, calls } = fetchMock([
      tokenResponse(),
      { status: 200, body: { number: 12, head: { sha: 'a'.repeat(40) } } },
    ]);
    const client = clientWith(fetchImpl);

    const pr = await client.getPullRequest('octocat', 'hello-world', 12);

    expect(pr.number).toBe(12);
    expect(calls).toHaveLength(2);

    const tokenCall = calls[0]!;
    expect(tokenCall.url).toBe('https://api.github.test/app/installations/421/access_tokens');
    expect(tokenCall.method).toBe('POST');
    expect(tokenCall.headers['authorization']).toMatch(/^Bearer ey/);

    const apiCall = calls[1]!;
    expect(apiCall.url).toBe('https://api.github.test/repos/octocat/hello-world/pulls/12');
    expect(apiCall.headers['authorization']).toBe('Bearer ghs_token1');
  });

  it('reuses the cached token across requests', async () => {
    const { fetchImpl, calls } = fetchMock([
      tokenResponse(),
      { status: 200, body: { number: 12 } },
      { status: 200, body: [{ filename: 'src/a.ts' }] },
    ]);
    const client = clientWith(fetchImpl);

    await client.getPullRequest('octocat', 'hello-world', 12);
    await client.getPullRequestFiles('octocat', 'hello-world', 12);

    // One token request + two API requests.
    expect(calls).toHaveLength(3);
    expect(calls[2]!.headers['authorization']).toBe('Bearer ghs_token1');
  });

  it('refreshes the token when it approaches expiry', async () => {
    const { fetchImpl, calls } = fetchMock([
      {
        status: 201,
        body: { token: 'ghs_old', expires_at: new Date(Date.now() + 60_000).toISOString() },
      },
      { status: 200, body: { number: 12 } },
      tokenResponse('ghs_fresh'),
      { status: 200, body: { number: 12 } },
    ]);
    const client = clientWith(fetchImpl); // default 5-minute refresh margin

    await client.getPullRequest('octocat', 'hello-world', 12);
    // Second request finds the cached token inside the 5-minute margin and
    // forces a refresh before use.
    await client.getPullRequest('octocat', 'hello-world', 12);

    expect(calls.filter((c) => c.url.endsWith('/access_tokens'))).toHaveLength(2);
    expect(calls[1]!.headers['authorization']).toBe('Bearer ghs_old');
    expect(calls[3]!.headers['authorization']).toBe('Bearer ghs_fresh');
  });

  it('retries once with a fresh token after a mid-flight 401', async () => {
    const { fetchImpl, calls } = fetchMock([
      tokenResponse('ghs_stale'),
      { status: 401, body: { message: 'Bad credentials' } },
      tokenResponse('ghs_fresh'),
      { status: 200, body: { number: 12 } },
    ]);
    const client = clientWith(fetchImpl);

    const pr = await client.getPullRequest('octocat', 'hello-world', 12);
    expect(pr.number).toBe(12);

    // token(stale), request(401), token(fresh), request(200).
    expect(calls).toHaveLength(4);
    expect(calls[3]!.headers['authorization']).toBe('Bearer ghs_fresh');
  });

  it('throws UnauthorizedError when the retry also gets a 401', async () => {
    const { fetchImpl } = fetchMock([
      tokenResponse(),
      { status: 401, body: { message: 'Bad credentials' } },
      tokenResponse(),
      { status: 401, body: { message: 'Bad credentials' } },
    ]);
    const client = clientWith(fetchImpl);

    await expect(client.getPullRequest('octocat', 'hello-world', 12)).rejects.toThrow(
      /Bad credentials/,
    );
  });

  it('throws AppAuthError when the installation cannot be authenticated', async () => {
    const { fetchImpl } = fetchMock([{ status: 404, body: { message: 'Not Found' } }]);
    const client = clientWith(fetchImpl);

    await expect(client.getPullRequest('octocat', 'hello-world', 12)).rejects.toThrow(AppAuthError);
  });

  it('maps a primary rate limit response to RateLimitError with a reset time', async () => {
    const { fetchImpl } = fetchMock([
      tokenResponse(),
      {
        status: 403,
        body: { message: 'API rate limit exceeded' },
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1893456000' },
      },
    ]);
    const client = clientWith(fetchImpl);

    const error = await client.getPullRequest('octocat', 'hello-world', 12).catch((e) => e);
    expect(error).toBeInstanceOf(RateLimitError);
    expect((error as RateLimitError).resetAt).toBe(new Date(1893456000 * 1000).toISOString());
  });

  it('maps 404 to NotFoundError and 422 to ValidationError', async () => {
    const { fetchImpl } = fetchMock([
      tokenResponse(),
      { status: 404, body: { message: 'Not Found' } },
      // Second call reuses the still-valid cached token; no second mint.
      { status: 422, body: { message: 'Validation Failed', errors: [{ field: 'title' }] } },
    ]);
    const client = clientWith(fetchImpl);

    await expect(client.getPullRequest('octocat', 'hello-world', 12)).rejects.toBeInstanceOf(
      NotFoundError,
    );
    const validationError = await client
      .getPullRequest('octocat', 'hello-world', 12)
      .catch((e) => e);
    expect(validationError).toBeInstanceOf(ValidationError);
    expect((validationError as ValidationError).issues).toEqual([{ field: 'title' }]);
  });
});

describe('GitHubClient getFileContents', () => {
  it('decodes base64 content into a UTF-8 string', async () => {
    const content = Buffer.from('console.log("hello")', 'utf8').toString('base64');
    const { fetchImpl } = fetchMock([
      tokenResponse(),
      {
        status: 200,
        body: {
          type: 'file',
          encoding: 'base64',
          content: content + '\n',
          name: 'index.ts',
        },
      },
    ]);
    const client = clientWith(fetchImpl);

    const result = await client.getFileContents('octocat', 'hello-world', 'src/index.ts', 'main');
    expect(result).toBe('console.log("hello")');
  });

  it('returns null on 404', async () => {
    const { fetchImpl } = fetchMock([
      tokenResponse(),
      { status: 404, body: { message: 'Not Found' } },
    ]);
    const client = clientWith(fetchImpl);

    const result = await client.getFileContents('octocat', 'hello-world', 'missing.ts', 'main');
    expect(result).toBeNull();
  });
});

describe('GitHubClient getDirectoryListing', () => {
  it('returns directory entries', async () => {
    const { fetchImpl } = fetchMock([
      tokenResponse(),
      {
        status: 200,
        body: [
          { type: 'file', name: 'util.ts', path: 'src/util.ts' },
          { type: 'dir', name: 'lib', path: 'src/lib' },
        ],
      },
    ]);
    const client = clientWith(fetchImpl);

    const entries = await client.getDirectoryListing('octocat', 'hello-world', 'src', 'main');
    expect(entries).toEqual([
      { type: 'file', name: 'util.ts', path: 'src/util.ts' },
      { type: 'dir', name: 'lib', path: 'src/lib' },
    ]);
  });

  it('returns an empty array on 404', async () => {
    const { fetchImpl } = fetchMock([
      tokenResponse(),
      { status: 404, body: { message: 'Not Found' } },
    ]);
    const client = clientWith(fetchImpl);

    const entries = await client.getDirectoryListing('octocat', 'hello-world', 'nope', 'main');
    expect(entries).toEqual([]);
  });
});
