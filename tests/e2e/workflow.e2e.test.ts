import { describe, expect, it } from 'vitest';
import { runEndpointSmokeCheck } from '../../scripts/smoke-check-endpoint.js';
import type { ChangedFileRecord } from '../../src/domain/review/context.types.js';
import { E2EPlatformHarness } from './e2e-harness.js';

const BASE_SHA = '1111111111111111111111111111111111111111';
const HEAD_SHA_1 = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const HEAD_SHA_2 = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

function makeInstallationPayload(
  action: 'created' | 'suspend' | 'unsuspend' | 'deleted',
  id = 101,
) {
  return {
    action,
    installation: {
      id,
      account: {
        id: 5001,
        login: 'acme-oss',
      },
    },
  };
}

function makeInstallationReposPayload(
  action: 'added' | 'removed',
  installationId = 101,
  repo = { id: 202, full_name: 'acme/widget' },
) {
  return {
    action,
    installation: { id: installationId },
    repositories_added: action === 'added' ? [repo] : [],
    repositories_removed: action === 'removed' ? [repo] : [],
  };
}

function makePullRequestPayload(params: {
  action?: string;
  installationId?: number;
  repositoryId?: number;
  repositoryFullName?: string;
  pullNumber?: number;
  headSha?: string;
  draft?: boolean;
}) {
  const pullNumber = params.pullNumber ?? 42;
  return {
    action: params.action ?? 'opened',
    number: pullNumber,
    installation: { id: params.installationId ?? 101 },
    repository: {
      id: params.repositoryId ?? 202,
      full_name: params.repositoryFullName ?? 'acme/widget',
    },
    pull_request: {
      number: pullNumber,
      draft: params.draft ?? false,
      head: {
        sha: params.headSha ?? HEAD_SHA_1,
        ref: 'feat/e2e-change',
      },
      base: {
        sha: BASE_SHA,
        ref: 'main',
      },
    },
  };
}

function makeCheckRunRerequestedPayload(params: {
  installationId?: number;
  repositoryId?: number;
  repositoryFullName?: string;
  pullNumber?: number;
  headSha?: string;
}) {
  return {
    action: 'rerequested',
    installation: { id: params.installationId ?? 101 },
    repository: {
      id: params.repositoryId ?? 202,
      full_name: params.repositoryFullName ?? 'acme/widget',
    },
    check_run: {
      id: 777,
      head_sha: params.headSha ?? HEAD_SHA_1,
      pull_requests: [{ number: params.pullNumber ?? 42 }],
    },
  };
}

describe('Section 16.4 End-to-End Workflows', () => {
  it('Scenario 1: installs the GitHub App and tracks selected repositories', async () => {
    const harness = new E2EPlatformHarness();

    const health = await harness.requestHealth();
    expect(health.statusCode).toBe(200);
    expect(JSON.parse(health.body)).toEqual({ status: 'ok' });

    const installRes = await harness.sendSignedWebhook(
      'installation',
      makeInstallationPayload('created', 101),
    );
    expect(installRes.statusCode).toBe(202);
    expect(JSON.parse(installRes.body)).toMatchObject({ outcome: 'accepted' });

    const reposRes = await harness.sendSignedWebhook(
      'installation_repositories',
      makeInstallationReposPayload('added', 101, { id: 202, full_name: 'acme/widget' }),
    );
    expect(reposRes.statusCode).toBe(202);

    expect(await harness.repository.getInstallationStatus(101)).toBe('active');
    expect(harness.repository.installationRepos.get(101)?.get(202)).toEqual({
      repositoryId: 202,
      fullName: 'acme/widget',
    });
  });

  it('Scenario 2: safe PR change completes Check Run with no unnecessary inline comments', async () => {
    const harness = new E2EPlatformHarness({
      githubState: {
        headShaSequence: [HEAD_SHA_1],
        changedFiles: [
          {
            filename: 'src/math.ts',
            status: 'modified',
            additions: 3,
            deletions: 0,
            patch: [
              '@@ -1,1 +1,4 @@',
              ' export const version = 1;',
              '+export function add(a: number, b: number): number {',
              '+  return a + b;',
              '+}',
            ].join('\n'),
          },
        ],
        fileContents: {
          'src/math.ts':
            'export const version = 1;\nexport function add(a: number, b: number): number {\n  return a + b;\n}\n',
        },
      },
    });

    await harness.sendSignedWebhook('installation', makeInstallationPayload('created', 101));
    const prRes = await harness.sendSignedWebhook('pull_request', makePullRequestPayload({}));
    expect(prRes.statusCode).toBe(202);
    const { review_id: reviewId } = JSON.parse(prRes.body) as { review_id: string };

    await harness.runUntilDrained();

    const job = await harness.repository.getById(reviewId);
    expect(job?.status).toBe('COMPLETED_NO_FINDINGS');
    expect(harness.checkRuns).toHaveLength(1);
    expect(harness.checkRuns[0]?.conclusion).toBe('success');
    expect(harness.prReviews).toHaveLength(0);
  });

  it('Scenario 3: seeded SQL injection pattern produces finding, evidence, and curated resource', async () => {
    const vulnerableLine = '  return db.query(`SELECT * FROM accounts WHERE owner = ${owner}`);';
    const harness = new E2EPlatformHarness({
      githubState: {
        headShaSequence: [HEAD_SHA_1],
        changedFiles: [
          {
            filename: 'src/db/accounts.ts',
            status: 'modified',
            additions: 1,
            deletions: 0,
            patch: [
              '@@ -1,2 +1,3 @@',
              ' export async function findAccounts(db: any, owner: string) {',
              `+${vulnerableLine}`,
              ' }',
            ].join('\n'),
          },
        ],
        fileContents: {
          'src/db/accounts.ts': `export async function findAccounts(db: any, owner: string) {\n${vulnerableLine}\n}`,
        },
      },
      openAiFetchFn: () =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              id: 'resp_e2e_sqli',
              status: 'completed',
              output_text: JSON.stringify({
                schema_version: '1.0',
                summary: 'Detected critical SQL injection in accounts lookup.',
                abstained: false,
                abstention_reason: null,
                findings: [
                  {
                    category: 'security',
                    severity: 'critical',
                    confidence: 0.96,
                    title: 'SQL injection via interpolated owner parameter',
                    path: 'src/db/accounts.ts',
                    line_start: 2,
                    line_end: 2,
                    side: 'RIGHT',
                    evidence: vulnerableLine.trim(),
                    problem: 'Interpolating user input directly into SQL template string.',
                    impact: 'Allows arbitrary query manipulation and data disclosure.',
                    recommendation:
                      'Use parameterized query binding instead of string interpolation.',
                    code_example:
                      'return db.query("SELECT * FROM accounts WHERE owner = $1", [owner]);',
                    cwe_id: 'CWE-89',
                    owasp_reference: 'A03:2021',
                    resource_ids: ['sql-injection-prevention'],
                    requires_human_confirmation: true,
                  },
                ],
              }),
              usage: { input_tokens: 450, output_tokens: 140 },
            }),
            { status: 200 },
          ),
        ),
    });

    const prRes = await harness.sendSignedWebhook('pull_request', makePullRequestPayload({}));
    const { review_id: reviewId } = JSON.parse(prRes.body) as { review_id: string };
    await harness.runUntilDrained();

    const job = await harness.repository.getById(reviewId);
    expect(job?.status).toBe('COMPLETED');
    expect(harness.checkRuns).toHaveLength(1);
    expect(harness.checkRuns[0]?.text ?? harness.checkRuns[0]?.summary).toContain('SQL injection');
    expect(harness.prReviews).toHaveLength(1);
    const commentBody = harness.prReviews[0]?.comments[0]?.body ?? '';
    expect(commentBody).toContain('CWE-89');
    expect(commentBody).toContain('owasp.org');
  });

  it('Scenario 4: duplicate webhook delivery produces only one logical review publication', async () => {
    const harness = new E2EPlatformHarness({
      githubState: {
        headShaSequence: [HEAD_SHA_1],
        changedFiles: [
          {
            filename: 'src/index.ts',
            status: 'modified',
            additions: 1,
            deletions: 0,
            patch: ['@@ -1,1 +1,2 @@', ' export const a = 1;', '+export const b = 2;'].join('\n'),
          },
        ],
        fileContents: { 'src/index.ts': 'export const a = 1;\nexport const b = 2;\n' },
      },
    });

    const payload = makePullRequestPayload({});
    const first = await harness.sendSignedWebhook('pull_request', payload, 'same-delivery-id');
    const duplicate = await harness.sendSignedWebhook('pull_request', payload, 'same-delivery-id');

    expect(first.statusCode).toBe(202);
    expect(JSON.parse(first.body)).toMatchObject({ outcome: 'accepted' });
    expect(duplicate.statusCode).toBe(200);
    expect(JSON.parse(duplicate.body)).toMatchObject({ outcome: 'duplicate' });

    await harness.runUntilDrained();
    expect(harness.checkRuns).toHaveLength(1);
  });

  it('Scenario 5: newer commit push supersedes earlier commit and skips stale publication', async () => {
    const harness = new E2EPlatformHarness({
      githubState: {
        // First freshness check sees HEAD_SHA_1; pre-publication freshness check sees HEAD_SHA_2
        headShaSequence: [HEAD_SHA_1, HEAD_SHA_2],
        changedFiles: [
          {
            filename: 'src/service.ts',
            status: 'modified',
            additions: 1,
            deletions: 0,
            patch: ['@@ -1,1 +1,2 @@', ' export const x = 1;', '+export const y = 2;'].join('\n'),
          },
        ],
        fileContents: { 'src/service.ts': 'export const x = 1;\nexport const y = 2;\n' },
      },
    });

    const pr1 = await harness.sendSignedWebhook(
      'pull_request',
      makePullRequestPayload({ action: 'opened', headSha: HEAD_SHA_1 }),
    );
    const { review_id: rev1 } = JSON.parse(pr1.body) as { review_id: string };

    await harness.runUntilDrained();

    const job1 = await harness.repository.getById(rev1);
    expect(job1?.status).toBe('SUPERSEDED');
    expect(job1?.supersededBySha).toBe(HEAD_SHA_2);
    expect(harness.checkRuns).toHaveLength(0);
    expect(harness.prReviews).toHaveLength(0);
  });

  it('Scenario 6: uninstalling App while work is queued cancels pending job cleanly', async () => {
    const harness = new E2EPlatformHarness({
      githubState: {
        headShaSequence: [HEAD_SHA_1],
      },
    });

    await harness.sendSignedWebhook('installation', makeInstallationPayload('created', 101));
    const prRes = await harness.sendSignedWebhook('pull_request', makePullRequestPayload({}));
    const { review_id: reviewId } = JSON.parse(prRes.body) as { review_id: string };

    // Enqueue to SQS before uninstall arrives
    await harness.drainOutbox();

    // App is deleted while message sits in queue
    const uninstallRes = await harness.sendSignedWebhook(
      'installation',
      makeInstallationPayload('deleted', 101),
    );
    expect(uninstallRes.statusCode).toBe(202);

    await harness.processNextQueueBatch();

    const job = await harness.repository.getById(reviewId);
    expect(job?.status).toBe('CANCELLED');
    expect(harness.checkRuns).toHaveLength(0);
  });

  it('Scenario 7: handles GitHub 429 throttling via bounded retries and AI outage via graceful degradation', async () => {
    const evalLine = '  return eval(userExpression);';
    const harness = new E2EPlatformHarness({
      githubState: {
        headShaSequence: [HEAD_SHA_1],
        // Fail first checkPrFreshness call with 429, then succeed on second SQS delivery
        transientThrottlesRemaining: 1,
        changedFiles: [
          {
            filename: 'src/eval-helper.ts',
            status: 'modified',
            additions: 1,
            deletions: 0,
            patch: [
              '@@ -1,2 +1,3 @@',
              ' export function runExpr(userExpression: string) {',
              `+${evalLine}`,
              ' }',
            ].join('\n'),
          },
        ],
        fileContents: {
          'src/eval-helper.ts': `export function runExpr(userExpression: string) {\n${evalLine}\n}`,
        },
      },
      // Simulate model-provider outage
      openAiFetchFn: () =>
        Promise.resolve(
          new Response(JSON.stringify({ error: { message: 'Overloaded' } }), { status: 503 }),
        ),
    });

    const prRes = await harness.sendSignedWebhook('pull_request', makePullRequestPayload({}));
    const { review_id: reviewId } = JSON.parse(prRes.body) as { review_id: string };

    await harness.drainOutbox();

    // First attempt hits GitHub 429 -> returned to SQS via batchItemFailures
    const attempt1 = await harness.processNextQueueBatch();
    expect(attempt1.failedMessageIds).toHaveLength(1);
    expect(harness.sqsQueue).toHaveLength(1);
    expect(harness.dlqMessages).toHaveLength(0);

    // Second attempt succeeds with GitHub, AI outage degrades gracefully to static analyzer + PARTIAL Check Run
    const attempt2 = await harness.processNextQueueBatch();
    expect(attempt2.failedMessageIds).toHaveLength(0);
    expect(harness.sqsQueue).toHaveLength(0);

    const job = await harness.repository.getById(reviewId);
    expect(job?.status).toBe('PARTIAL');
    expect(harness.checkRuns).toHaveLength(1);
    expect(harness.checkRuns[0]?.title).toContain('Partial');
  });

  it('Scenario 8: enforces large PR size policy and publishes partial-review disclosure', async () => {
    const files: ChangedFileRecord[] = [
      {
        filename: 'src/a.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch: ['@@ -1,1 +1,2 @@', ' export const a = 1;', '+export const b = 2;'].join('\n'),
      },
      {
        filename: 'src/b.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch: ['@@ -1,1 +1,2 @@', ' export const c = 3;', '+export const d = 4;'].join('\n'),
      },
      {
        filename: 'src/c.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch: ['@@ -1,1 +1,2 @@', ' export const e = 5;', '+export const f = 6;'].join('\n'),
      },
    ];

    const harness = new E2EPlatformHarness({
      githubState: {
        headShaSequence: [HEAD_SHA_1],
        changedFiles: files,
        fileContents: {
          'src/a.ts': 'export const a = 1;\nexport const b = 2;\n',
          'src/b.ts': 'export const c = 3;\nexport const d = 4;\n',
          'src/c.ts': 'export const e = 5;\nexport const f = 6;\n',
        },
      },
      contextBudgetPolicy: {
        maxFiles: 2,
        maxTotalChangedLines: 500,
        maxContextTokens: 10_000,
        surroundingContextLines: 10,
      },
    });

    const prRes = await harness.sendSignedWebhook('pull_request', makePullRequestPayload({}));
    const { review_id: reviewId } = JSON.parse(prRes.body) as { review_id: string };
    await harness.runUntilDrained();

    const job = await harness.repository.getById(reviewId);
    expect(job?.status).toBe('PARTIAL');
    expect(harness.checkRuns).toHaveLength(1);
    expect(harness.checkRuns[0]?.text ?? harness.checkRuns[0]?.summary).toContain('src/c.ts');
  });

  it('Scenario 9: skips unsupported file types with clear reason', async () => {
    const harness = new E2EPlatformHarness({
      githubState: {
        headShaSequence: [HEAD_SHA_1],
        changedFiles: [
          {
            filename: 'src/ok.ts',
            status: 'modified',
            additions: 1,
            deletions: 0,
            patch: ['@@ -1,1 +1,2 @@', ' export const ok = true;', '+export const extra = 1;'].join(
              '\n',
            ),
          },
          {
            filename: 'assets/diagram.png',
            status: 'added',
            additions: 0,
            deletions: 0,
          },
        ],
        fileContents: {
          'src/ok.ts': 'export const ok = true;\nexport const extra = 1;\n',
        },
      },
    });

    const prRes = await harness.sendSignedWebhook('pull_request', makePullRequestPayload({}));
    const { review_id: reviewId } = JSON.parse(prRes.body) as { review_id: string };
    await harness.runUntilDrained();

    const job = await harness.repository.getById(reviewId);
    expect(job?.status).toBe('COMPLETED_NO_FINDINGS');
    expect(harness.checkRuns).toHaveLength(1);
    const checkText = harness.checkRuns[0]?.text ?? harness.checkRuns[0]?.summary ?? '';
    expect(checkText).toContain('assets/diagram.png');
    expect(checkText).toContain('missing_patch_or_binary');
  });

  it('Scenario 10: handles check_run.rerequested as a controlled new analysis', async () => {
    const harness = new E2EPlatformHarness({
      githubState: {
        headShaSequence: [HEAD_SHA_1],
        changedFiles: [
          {
            filename: 'src/ok.ts',
            status: 'modified',
            additions: 1,
            deletions: 0,
            patch: ['@@ -1,1 +1,2 @@', ' export const ok = true;', '+export const rerun = 1;'].join(
              '\n',
            ),
          },
        ],
        fileContents: {
          'src/ok.ts': 'export const ok = true;\nexport const rerun = 1;\n',
        },
      },
    });

    // Initial PR review completes
    const initialRes = await harness.sendSignedWebhook('pull_request', makePullRequestPayload({}));
    const { review_id: firstReviewId } = JSON.parse(initialRes.body) as { review_id: string };
    await harness.runUntilDrained();
    expect((await harness.repository.getById(firstReviewId))?.status).toBe('COMPLETED_NO_FINDINGS');

    // Maintainer clicks "Re-run" on the GitHub Check Run
    const rerunRes = await harness.sendSignedWebhook(
      'check_run',
      makeCheckRunRerequestedPayload({}),
      'del-rerun-10',
    );
    expect(rerunRes.statusCode).toBe(202);
    const { review_id: rerunReviewId } = JSON.parse(rerunRes.body) as { review_id: string };
    expect(rerunReviewId).not.toBe(firstReviewId);

    await harness.runUntilDrained();
    expect((await harness.repository.getById(rerunReviewId))?.status).toBe('COMPLETED_NO_FINDINGS');
    expect(harness.checkRuns).toHaveLength(2);
  });
});

describe.runIf(process.env['E2E_LIVE'] === 'true')('Live Deployed Endpoint E2E', () => {
  it('verifies deployed health, signature rejection, and signed ping delivery', async () => {
    const baseUrl = process.env['E2E_BASE_URL'];
    if (!baseUrl) {
      throw new Error('E2E_BASE_URL must be set when E2E_LIVE=true');
    }

    const webhookSecret = process.env['E2E_WEBHOOK_SECRET'];
    const report = await runEndpointSmokeCheck({
      baseUrl,
      ...(webhookSecret !== undefined ? { webhookSecret } : {}),
    });

    expect(report.ok).toBe(true);
    expect(report.checks.every((check) => check.ok)).toBe(true);
  });
});
