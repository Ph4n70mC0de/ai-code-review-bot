import { createAppJwt } from './app-auth.js';
import {
  AppAuthError,
  GitHubApiError,
  NotFoundError,
  RateLimitError,
  UnauthorizedError,
  ValidationError,
} from './errors.js';
import type { DirectoryEntry, FileContent, PullRequest, PullRequestFile } from './types.js';

export interface FetchLikeRequest {
  method: string;
  headers: Record<string, string>;
  body?: string;
}

export interface FetchLikeResponse {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export type FetchLike = (url: string, init: FetchLikeRequest) => Promise<FetchLikeResponse>;

const defaultFetch: FetchLike = async (url, init) => {
  const response = await fetch(url, init);
  return {
    status: response.status,
    headers: response.headers,
    text: () => response.text(),
  };
};

const DEFAULT_API_BASE = 'https://api.github.com';
/** Refresh cached installation tokens this long before their expiry. */
const DEFAULT_TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;
const API_VERSION = '2022-11-28';
const USER_AGENT = 'ai-code-review-bot';

export interface GitHubClientOptions {
  appId: string;
  privateKey: string;
  installationId: number;
  /** Override for tests and GitHub Enterprise Server. */
  apiBaseUrl?: string;
  fetchImpl?: FetchLike;
  tokenRefreshMarginMs?: number;
}

interface CachedInstallationToken {
  token: string;
  expiresAtMs: number;
}

export class GitHubClient {
  private readonly options: GitHubClientOptions;
  private readonly fetchImpl: FetchLike;
  private readonly apiBase: string;
  private cachedToken: CachedInstallationToken | null = null;

  constructor(options: GitHubClientOptions) {
    this.options = options;
    this.fetchImpl = options.fetchImpl ?? defaultFetch;
    this.apiBase = options.apiBaseUrl ?? DEFAULT_API_BASE;
  }

  async getPullRequest(owner: string, repo: string, pullNumber: number): Promise<PullRequest> {
    return this.request<PullRequest>('GET', `/repos/${owner}/${repo}/pulls/${pullNumber}`);
  }

  async getPullRequestFiles(
    owner: string,
    repo: string,
    pullNumber: number,
  ): Promise<PullRequestFile[]> {
    return this.request<PullRequestFile[]>(
      'GET',
      `/repos/${owner}/${repo}/pulls/${pullNumber}/files`,
    );
  }

  /**
   * Fetches a single file's contents from the repository at the given ref.
   * Returns the decoded UTF-8 content, or null when the file does not exist
   * (404). Throws other GitHub errors (rate limit, auth, etc.).
   *
   * The GitHub Contents API encodes file content as base64 and inserts
   * newlines every 76 characters; this helper strips those and decodes.
   */
  async getFileContents(
    owner: string,
    repo: string,
    path: string,
    ref: string,
  ): Promise<string | null> {
    try {
      const data = await this.request<FileContent>(
        'GET',
        `/repos/${owner}/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`,
      );

      if (data.encoding === 'base64') {
        return Buffer.from(data.content.replace(/\n/g, ''), 'base64').toString('utf8');
      }

      return data.content;
    } catch (error) {
      if (error instanceof NotFoundError) {
        return null;
      }
      throw error;
    }
  }

  /**
   * Lists the immediate contents of a directory at the given ref. Returns an
   * empty array when the path does not exist or is a file. Used by the context
   * builder to discover nearby files (e.g. a sibling test file).
   */
  async getDirectoryListing(
    owner: string,
    repo: string,
    path: string,
    ref: string,
  ): Promise<DirectoryEntry[]> {
    try {
      return await this.request<DirectoryEntry[]>(
        'GET',
        `/repos/${owner}/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`,
      );
    } catch (error) {
      if (error instanceof NotFoundError) {
        return [];
      }
      throw error;
    }
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const response = await this.send(method, path, body, false);

    if (response.status === 401) {
      // A 401 almost always means the cached installation token expired
      // mid-flight. Force a refresh and retry once; a second 401 is a real
      // credential problem and must surface.
      const retry = await this.send(method, path, body, true);
      if (retry.status === 401) {
        throw await this.errorFor(retry, path);
      }
      return this.parseOk<T>(retry, path);
    }

    return this.parseOk<T>(response, path);
  }

  private async send(
    method: string,
    path: string,
    body: unknown,
    forceTokenRefresh: boolean,
  ): Promise<FetchLikeResponse> {
    const token = await this.getInstallationToken(forceTokenRefresh);

    return this.fetchImpl(`${this.apiBase}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'x-github-api-version': API_VERSION,
        'user-agent': USER_AGENT,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  private async getInstallationToken(forceRefresh: boolean): Promise<string> {
    const now = Date.now();
    const margin = this.options.tokenRefreshMarginMs ?? DEFAULT_TOKEN_REFRESH_MARGIN_MS;

    if (!forceRefresh && this.cachedToken && now < this.cachedToken.expiresAtMs - margin) {
      return this.cachedToken.token;
    }

    const jwt = createAppJwt({
      appId: this.options.appId,
      privateKey: this.options.privateKey,
    });

    const response = await this.fetchImpl(
      `${this.apiBase}/app/installations/${this.options.installationId}/access_tokens`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${jwt}`,
          accept: 'application/vnd.github+json',
          'content-type': 'application/json',
          'x-github-api-version': API_VERSION,
          'user-agent': USER_AGENT,
        },
      },
    );

    if (response.status === 401 || response.status === 404) {
      throw new AppAuthError(
        `installation token request failed with status ${response.status} — check the app id, private key, and installation id`,
      );
    }
    if (response.status !== 201) {
      throw new GitHubApiError(
        `installation token request failed with status ${response.status}`,
        response.status,
        `/app/installations/${this.options.installationId}/access_tokens`,
      );
    }

    const payload = JSON.parse(await response.text()) as { token?: string; expires_at?: string };
    if (typeof payload.token !== 'string' || typeof payload.expires_at !== 'string') {
      throw new AppAuthError('installation token response is missing token or expires_at');
    }

    const expiresAtMs = Date.parse(payload.expires_at);
    if (Number.isNaN(expiresAtMs)) {
      throw new AppAuthError(`installation token has invalid expires_at: ${payload.expires_at}`);
    }

    this.cachedToken = { token: payload.token, expiresAtMs };
    return payload.token;
  }

  private async parseOk<T>(response: FetchLikeResponse, path: string): Promise<T> {
    if (response.status >= 200 && response.status < 300) {
      const text = await response.text();
      return (text === '' ? undefined : JSON.parse(text)) as T;
    }
    throw await this.errorFor(response, path);
  }

  private async errorFor(response: FetchLikeResponse, path: string): Promise<GitHubApiError> {
    const text = await response.text();
    let message = text;
    let issues: unknown;
    try {
      const parsed = JSON.parse(text) as { message?: string; errors?: unknown };
      message = parsed.message ?? text;
      issues = parsed.errors;
    } catch {
      // Non-JSON error body; keep the raw text as the message.
    }

    if (response.status === 401) {
      return new UnauthorizedError(message, response.status, path);
    }
    if (response.status === 404) {
      return new NotFoundError(message, response.status, path);
    }
    if (response.status === 422) {
      return new ValidationError(message, response.status, path, issues);
    }
    if (response.status === 403 && response.headers.get('x-ratelimit-remaining') === '0') {
      const resetHeader = response.headers.get('x-ratelimit-reset');
      const resetAt =
        resetHeader !== null && Number.isFinite(Number(resetHeader))
          ? new Date(Number(resetHeader) * 1000).toISOString()
          : undefined;
      return new RateLimitError(message, response.status, path, resetAt);
    }

    return new GitHubApiError(
      `GitHub API request to ${path} failed with status ${response.status}: ${message}`,
      response.status,
      path,
    );
  }
}
