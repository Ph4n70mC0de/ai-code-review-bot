import { describe, expect, it, vi } from 'vitest';
import type { GitHubClient } from '../../../../src/application/review-orchestrator/github.port.js';
import { PrContextService } from '../../../../src/application/review-orchestrator/pr-context.service.js';
import type { ReviewQueueMessage } from '../../../../src/application/webhook/ports.js';
import type {
  ChangedFileRecord,
  PullRequestSnapshot,
} from '../../../../src/domain/review/context.types.js';
import type { AppError } from '../../../../src/shared/errors.js';
import { createLogger } from '../../../../src/shared/logger.js';

function makeMessage(overrides: Partial<ReviewQueueMessage> = {}): ReviewQueueMessage {
  return {
    reviewId: 'review#10#20#42#head999#1.0.0',
    outboxId: 'outbox#review#10#20#42#head999#1.0.0',
    deliveryId: 'del-1',
    correlationId: 'corr-1',
    installationId: 10,
    repositoryId: 20,
    repositoryFullName: 'Ph4n70mC0de/demo',
    pullNumber: 42,
    headSha: 'head999',
    baseSha: 'base000',
    reviewProfileVersion: '1.0.0',
    enqueuedAt: '2026-12-16T00:00:00.000Z',
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<PullRequestSnapshot> = {}): PullRequestSnapshot {
  return {
    number: 42,
    title: 'Improve auth validation',
    body: 'Checks token prefix',
    state: 'open',
    draft: false,
    baseRef: 'main',
    baseSha: 'base000',
    headRef: 'feat/auth',
    headSha: 'head999',
    authorLogin: 'contributor-1',
    ...overrides,
  };
}

function makeGitHubClient(
  files: ChangedFileRecord[],
  snapshot: PullRequestSnapshot = makeSnapshot(),
): GitHubClient {
  return {
    getPullRequest: vi.fn().mockResolvedValue(snapshot),
    getCurrentPullRequestHead: vi.fn().mockResolvedValue({
      headSha: snapshot.headSha,
      state: snapshot.state,
    }),
    listChangedFiles: vi.fn().mockResolvedValue(files),
    getFileContent: vi.fn<GitHubClient['getFileContent']>().mockImplementation(async ({ path }) =>
      Promise.resolve({
        path,
        content: `// source for ${path}\nexport const ok = true;\n`,
        sizeBytes: 42,
      }),
    ),
    createOrUpdateCheckRun: vi.fn().mockResolvedValue({ checkRunId: 1 }),
    createPullRequestReview: vi.fn().mockResolvedValue({ reviewId: 2 }),
  };
}

describe('PrContextService', () => {
  it('collects bounded source context and parsed diffs while never fetching secret-bearing files', async () => {
    const files: ChangedFileRecord[] = [
      {
        filename: 'src/auth/verify.ts',
        status: 'modified',
        additions: 2,
        deletions: 1,
        patch: '@@ -1,2 +1,3 @@\n export const ok = true;\n+const safe = 1;',
      },
      {
        filename: 'scripts/helper.py',
        status: 'added',
        additions: 2,
        deletions: 0,
        patch: '@@ -0,0 +1,2 @@\n+def f():\n+    return 1',
      },
      {
        filename: '.env',
        status: 'added',
        additions: 1,
        deletions: 0,
        patch: '@@ -0,0 +1 @@\n+SECRET=123',
      },
      {
        filename: 'package-lock.json',
        status: 'modified',
        additions: 100,
        deletions: 80,
        patch: '@@ -1 +1 @@',
      },
    ];

    const githubClient = makeGitHubClient(files);
    const service = new PrContextService({
      githubClient,
      logger: createLogger({ level: 'error', sink: () => undefined }),
    });

    const result = await service.prepareContext(makeMessage());
    expect(result.status).toBe('ready');
    if (result.status !== 'ready') {
      return;
    }

    expect(result.context.files.map((f) => f.path)).toEqual([
      'src/auth/verify.ts',
      'scripts/helper.py',
    ]);
    expect(result.context.files[0]?.parsedDiff.addedLines).toEqual([2]);
    expect(result.context.skippedFiles).toEqual([
      { path: '.env', reason: 'secret_bearing_path' },
      { path: 'package-lock.json', reason: 'lockfile_or_vendor' },
    ]);
    expect(result.context.isPartial).toBe(false);

    // Crucial security invariant: getFileContent must NEVER be called for .env or skipped files
    const fetchedPaths = vi
      .mocked(githubClient.getFileContent)
      .mock.calls.map((call) => call[0].path);
    expect(fetchedPaths).not.toContain('.env');
    expect(fetchedPaths).not.toContain('package-lock.json');
  });

  it('prioritizes security-sensitive files and marks large PRs partial when budget caps apply', async () => {
    const files: ChangedFileRecord[] = [
      {
        filename: 'src/utils/a.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch: '@@ -1 +1 @@\n+const a = 1;',
      },
      {
        filename: 'src/auth/session.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch: '@@ -1 +1 @@\n+const token = verify();',
      },
      {
        filename: 'src/utils/b.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch: '@@ -1 +1 @@\n+const b = 2;',
      },
    ];

    const githubClient = makeGitHubClient(files);
    const service = new PrContextService({
      githubClient,
      logger: createLogger({ level: 'error', sink: () => undefined }),
      budgetPolicy: {
        maxFiles: 1,
        maxTotalChangedLines: 5000,
        maxContextTokens: 20_000,
        surroundingContextLines: 20,
      },
    });

    const result = await service.prepareContext(makeMessage());
    expect(result.status).toBe('ready');
    if (result.status !== 'ready') {
      return;
    }

    expect(result.context.files.map((f) => f.path)).toEqual(['src/auth/session.ts']);
    expect(result.context.isPartial).toBe(true);
    expect(result.context.partialReasons).toContain('max_files_budget_exceeded');
    expect(result.context.skippedFiles).toEqual(
      expect.arrayContaining([
        { path: 'src/utils/a.ts', reason: 'budget_exceeded' },
        { path: 'src/utils/b.ts', reason: 'budget_exceeded' },
      ]),
    );
  });

  it('throws PR_SUPERSEDED when fetched PR head SHA differs from expected job SHA', async () => {
    const githubClient = makeGitHubClient([], makeSnapshot({ headSha: 'newer-commit-sha' }));
    const service = new PrContextService({
      githubClient,
      logger: createLogger({ level: 'error', sink: () => undefined }),
    });

    await expect(service.prepareContext(makeMessage({ headSha: 'head999' }))).rejects.toMatchObject(
      {
        code: 'PR_SUPERSEDED',
      } satisfies Partial<AppError>,
    );
  });

  it('returns skipped when PR is closed or has zero reviewable files', async () => {
    const closedClient = makeGitHubClient([], makeSnapshot({ state: 'closed' }));
    const closedService = new PrContextService({
      githubClient: closedClient,
      logger: createLogger({ level: 'error', sink: () => undefined }),
    });
    expect(await closedService.prepareContext(makeMessage())).toEqual({
      status: 'skipped',
      reason: 'pull_request_closed',
      skippedFiles: [],
    });

    const unsupportedOnlyClient = makeGitHubClient([
      {
        filename: 'README.md',
        status: 'modified',
        additions: 2,
        deletions: 0,
        patch: '@@ -1 +1,2 @@\n+hello',
      },
    ]);
    const unsupportedService = new PrContextService({
      githubClient: unsupportedOnlyClient,
      logger: createLogger({ level: 'error', sink: () => undefined }),
    });
    expect(await unsupportedService.prepareContext(makeMessage())).toEqual({
      status: 'skipped',
      reason: 'no_reviewable_files',
      skippedFiles: [{ path: 'README.md', reason: 'unsupported_language' }],
    });
  });
});
