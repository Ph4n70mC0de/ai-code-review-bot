import { Octokit } from '@octokit/rest';
import type {
  GitHubClient,
  PullRequestHeadState,
} from '../../application/review-orchestrator/github.port.js';
import type {
  ChangedFileRecord,
  CheckRunInput,
  CheckRunResult,
  PullRequestRef,
  PullRequestReviewInput,
  PullRequestReviewResult,
  PullRequestSnapshot,
  RepositoryFileContent,
  RepositoryFileRef,
} from '../../domain/review/context.types.js';
import { mapGitHubError } from './github-error-mapper.js';
import type { InstallationTokenProvider } from './installation-token.provider.js';

export interface OctokitPullGetResponse {
  data: {
    number: number;
    title: string;
    body: string | null;
    state: string;
    draft?: boolean | undefined;
    base: { ref: string; sha: string };
    head: { ref: string; sha: string };
    user: { login: string } | null;
  };
}

export interface OctokitListFilesResponse {
  data: Array<{
    filename: string;
    previous_filename?: string | undefined;
    status: string;
    additions: number;
    deletions: number;
    patch?: string | undefined;
  }>;
}

export interface OctokitContentResponse {
  data:
    | {
        type?: string | undefined;
        encoding?: string | undefined;
        size?: number | undefined;
        content?: string | undefined;
      }
    | Array<unknown>;
}

export interface OctokitLike {
  rest: {
    pulls: {
      get: (params: {
        owner: string;
        repo: string;
        pull_number: number;
      }) => Promise<OctokitPullGetResponse>;
      listFiles: (params: {
        owner: string;
        repo: string;
        pull_number: number;
        per_page: number;
        page: number;
      }) => Promise<OctokitListFilesResponse>;
      createReview: (params: {
        owner: string;
        repo: string;
        pull_number: number;
        commit_id: string;
        body: string;
        event: 'COMMENT';
        comments: Array<{
          path: string;
          line: number;
          side: 'LEFT' | 'RIGHT';
          start_line?: number;
          start_side?: 'LEFT' | 'RIGHT';
          body: string;
        }>;
      }) => Promise<{ data: { id: number; html_url?: string } }>;
    };
    repos: {
      getContent: (params: {
        owner: string;
        repo: string;
        path: string;
        ref: string;
      }) => Promise<OctokitContentResponse>;
    };
    checks: {
      create: (
        params: Record<string, unknown>,
      ) => Promise<{ data: { id: number; html_url?: string } }>;
      update: (
        params: Record<string, unknown>,
      ) => Promise<{ data: { id: number; html_url?: string } }>;
    };
  };
}

export interface OctokitGitHubClientOptions {
  readonly tokenProvider: InstallationTokenProvider;
  readonly createOctokit?: ((token: string) => OctokitLike) | undefined;
  readonly maxFilePages?: number | undefined;
  readonly maxFileSizeBytes?: number | undefined;
}

const DEFAULT_MAX_FILE_PAGES = 30;
const DEFAULT_MAX_FILE_SIZE_BYTES = 512_000;
const FILES_PER_PAGE = 100;

function normalizeFileStatus(status: string): ChangedFileRecord['status'] {
  switch (status) {
    case 'added':
    case 'modified':
    case 'removed':
    case 'renamed':
    case 'copied':
    case 'changed':
    case 'unchanged':
      return status;
    default:
      return 'modified';
  }
}

/**
 * Octokit implementation of GitHubClient, keeping Octokit types isolated at the adapter boundary.
 */
export class OctokitGitHubClient implements GitHubClient {
  readonly maxFilesCapacity: number;
  private readonly tokenProvider: InstallationTokenProvider;
  private readonly createOctokit: (token: string) => OctokitLike;
  private readonly maxFilePages: number;
  private readonly maxFileSizeBytes: number;

  constructor(options: OctokitGitHubClientOptions) {
    this.tokenProvider = options.tokenProvider;
    this.createOctokit =
      options.createOctokit ??
      ((token: string) =>
        new Octokit({
          auth: token,
          request: { timeout: 15_000 },
        }) as unknown as OctokitLike);
    this.maxFilePages = options.maxFilePages ?? DEFAULT_MAX_FILE_PAGES;
    this.maxFilesCapacity = this.maxFilePages * FILES_PER_PAGE;
    this.maxFileSizeBytes = options.maxFileSizeBytes ?? DEFAULT_MAX_FILE_SIZE_BYTES;
  }

  private async fetchToken(installationId: number): Promise<string> {
    try {
      return await this.tokenProvider.getToken(installationId);
    } catch (error) {
      // Map Octokit HTTP errors (e.g., 429/5xx) and fetch network errors while letting AWS SDK errors pass through.
      const errObj = (typeof error === 'object' && error !== null ? error : {}) as {
        status?: unknown;
        $metadata?: unknown;
        name?: unknown;
        code?: unknown;
        cause?: { code?: unknown } | undefined;
      };
      if (errObj.$metadata !== undefined) {
        throw error;
      }
      const errCode = typeof errObj.code === 'string' ? errObj.code : errObj.cause?.code;
      const isNetworkError =
        errObj.name === 'AbortError' ||
        errObj.name === 'TimeoutError' ||
        errObj.name === 'TypeError' ||
        errCode === 'ETIMEDOUT' ||
        errCode === 'ECONNRESET' ||
        errCode === 'ENOTFOUND' ||
        errCode === 'EAI_AGAIN';
      if (typeof errObj.status === 'number' || isNetworkError) {
        throw mapGitHubError(error);
      }
      throw error;
    }
  }

  private async withClient<T>(
    installationId: number,
    fn: (octokit: OctokitLike) => Promise<T>,
  ): Promise<T> {
    const token = await this.fetchToken(installationId);
    try {
      const octokit = this.createOctokit(token);
      return await fn(octokit);
    } catch (error) {
      const status =
        typeof error === 'object' && error !== null
          ? (error as { status?: unknown }).status
          : undefined;
      if (status === 401 && this.tokenProvider.invalidate) {
        this.tokenProvider.invalidate(installationId);
        const refreshedToken = await this.fetchToken(installationId);
        try {
          const refreshedOctokit = this.createOctokit(refreshedToken);
          return await fn(refreshedOctokit);
        } catch (retryError) {
          throw mapGitHubError(retryError);
        }
      }
      throw mapGitHubError(error);
    }
  }

  async getPullRequest(input: PullRequestRef): Promise<PullRequestSnapshot> {
    return this.withClient(input.installationId, async (octokit) => {
      const { data } = await octokit.rest.pulls.get({
        owner: input.owner,
        repo: input.repo,
        pull_number: input.pullNumber,
      });

      return {
        number: data.number,
        title: data.title,
        body: data.body,
        state: data.state === 'closed' ? 'closed' : 'open',
        draft: Boolean(data.draft),
        baseRef: data.base.ref,
        baseSha: data.base.sha,
        headRef: data.head.ref,
        headSha: data.head.sha,
        authorLogin: data.user?.login ?? null,
      };
    });
  }

  async getCurrentPullRequestHead(input: PullRequestRef): Promise<PullRequestHeadState> {
    const snapshot = await this.getPullRequest(input);
    return {
      headSha: snapshot.headSha,
      state: snapshot.state,
    };
  }

  async listChangedFiles(input: PullRequestRef): Promise<ChangedFileRecord[]> {
    return this.withClient(input.installationId, async (octokit) => {
      const collected: ChangedFileRecord[] = [];

      for (let page = 1; page <= this.maxFilePages; page += 1) {
        const { data } = await octokit.rest.pulls.listFiles({
          owner: input.owner,
          repo: input.repo,
          pull_number: input.pullNumber,
          per_page: FILES_PER_PAGE,
          page,
        });

        for (const item of data) {
          collected.push({
            filename: item.filename,
            ...(item.previous_filename !== undefined
              ? { previousFilename: item.previous_filename }
              : {}),
            status: normalizeFileStatus(item.status),
            additions: item.additions,
            deletions: item.deletions,
            ...(item.patch !== undefined ? { patch: item.patch } : {}),
          });
        }

        if (data.length < FILES_PER_PAGE) {
          break;
        }
      }

      return collected;
    });
  }

  async getFileContent(input: RepositoryFileRef): Promise<RepositoryFileContent | null> {
    return this.withClient(input.installationId, async (octokit) => {
      let response: OctokitContentResponse;
      try {
        response = await octokit.rest.repos.getContent({
          owner: input.owner,
          repo: input.repo,
          path: input.path,
          ref: input.ref,
        });
      } catch (error) {
        const err = (typeof error === 'object' && error !== null ? error : {}) as {
          status?: unknown;
          message?: unknown;
          response?: { data?: { errors?: Array<{ code?: unknown }> } };
        };
        if (err.status === 404) {
          return null;
        }
        const tooLargeError =
          err.status === 403 &&
          ((typeof err.message === 'string' && /too large|too_large/i.test(err.message)) ||
            (Array.isArray(err.response?.data?.errors) &&
              err.response.data.errors.some((e) => e.code === 'too_large')));
        if (tooLargeError) {
          return null;
        }
        throw error;
      }

      if (Array.isArray(response.data)) {
        return null;
      }

      if (
        response.data.type !== 'file' ||
        response.data.encoding !== 'base64' ||
        typeof response.data.content !== 'string'
      ) {
        return null;
      }

      if (typeof response.data.size === 'number' && response.data.size > this.maxFileSizeBytes) {
        return null;
      }

      const buffer = Buffer.from(response.data.content.replace(/\n/g, ''), 'base64');
      if (buffer.byteLength > this.maxFileSizeBytes) {
        return null;
      }

      return {
        path: input.path,
        content: buffer.toString('utf8'),
        sizeBytes: buffer.byteLength,
      };
    });
  }

  async createOrUpdateCheckRun(input: CheckRunInput): Promise<CheckRunResult> {
    return this.withClient(input.installationId, async (octokit) => {
      const output = {
        title: input.title,
        summary: input.summary,
        ...(input.text !== undefined ? { text: input.text } : {}),
      };

      if (input.checkRunId !== undefined) {
        const { data } = await octokit.rest.checks.update({
          owner: input.owner,
          repo: input.repo,
          check_run_id: input.checkRunId,
          status: input.status,
          ...(input.conclusion !== undefined ? { conclusion: input.conclusion } : {}),
          output,
        });
        return {
          checkRunId: data.id,
          ...(data.html_url !== undefined ? { htmlUrl: data.html_url } : {}),
        };
      }

      const { data } = await octokit.rest.checks.create({
        owner: input.owner,
        repo: input.repo,
        name: input.name,
        head_sha: input.headSha,
        status: input.status,
        ...(input.conclusion !== undefined ? { conclusion: input.conclusion } : {}),
        output,
      });

      return {
        checkRunId: data.id,
        ...(data.html_url !== undefined ? { htmlUrl: data.html_url } : {}),
      };
    });
  }

  async createPullRequestReview(input: PullRequestReviewInput): Promise<PullRequestReviewResult> {
    return this.withClient(input.installationId, async (octokit) => {
      const { data } = await octokit.rest.pulls.createReview({
        owner: input.owner,
        repo: input.repo,
        pull_number: input.pullNumber,
        commit_id: input.commitId,
        body: input.body,
        event: input.event,
        comments: input.comments.map((c) => ({
          path: c.path,
          line: c.line,
          side: c.side,
          ...(c.startLine !== undefined && c.startLine < c.line
            ? { start_line: c.startLine, start_side: c.startSide ?? c.side }
            : {}),
          body: c.body,
        })),
      });

      return {
        reviewId: data.id,
        ...(data.html_url !== undefined ? { htmlUrl: data.html_url } : {}),
      };
    });
  }
}
