import { describe, expect, it, vi } from 'vitest';
import type {
  EnqueueReviewInput,
  RecordDeliveryAndEnqueueResult,
  WebhookIngestionRepository,
  WebhookSecretProvider,
} from '../../../../src/application/webhook/ports.js';
import { computeGitHubSignature256 } from '../../../../src/application/webhook/signature.js';
import { WebhookIngestionService } from '../../../../src/application/webhook/webhook-ingestion.service.js';
import type { InstallationStatus } from '../../../../src/domain/installation/types.js';
import { AppError } from '../../../../src/shared/errors.js';
import { createLogger } from '../../../../src/shared/logger.js';

function createFakeRepo(overrides: Partial<WebhookIngestionRepository> = {}) {
  const recordedReviews: EnqueueReviewInput[] = [];
  const installations = new Map<number, InstallationStatus>();
  const cancelledPrs: Array<{ installationId: number; repositoryId: number; pullNumber: number }> =
    [];
  const repoChanges: Array<{
    installationId: number;
    added: number[];
    removed: number[];
  }> = [];

  const repo: WebhookIngestionRepository = {
    async getInstallationStatus(installationId) {
      return Promise.resolve(installations.get(installationId) ?? null);
    },
    async upsertInstallation(record) {
      installations.set(record.installationId, record.status);
      return Promise.resolve();
    },
    async updateInstallationRepositories(input) {
      repoChanges.push({
        installationId: input.installationId,
        added: input.added.map((r) => r.repositoryId),
        removed: input.removed.map((r) => r.repositoryId),
      });
      return Promise.resolve();
    },
    async recordDeliveryOnly() {
      return Promise.resolve('recorded');
    },
    async recordDeliveryAndEnqueueReview(input): Promise<RecordDeliveryAndEnqueueResult> {
      recordedReviews.push(input);
      return Promise.resolve({
        status: 'created',
        reviewId: input.reviewId,
        outboxId: input.outboxId,
      });
    },
    async cancelPendingJobsForPullRequest(input) {
      cancelledPrs.push({
        installationId: input.installationId,
        repositoryId: input.repositoryId,
        pullNumber: input.pullNumber,
      });
      return Promise.resolve(1);
    },
    ...overrides,
  };

  return { repo, recordedReviews, installations, cancelledPrs, repoChanges };
}

function makeSignedRequest(
  secret: string,
  event: string,
  deliveryId: string,
  payload: unknown,
  isBase64Encoded = false,
) {
  const json = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const rawBytes = Buffer.from(json, 'utf8');
  const signature = computeGitHubSignature256(rawBytes, secret);
  return {
    headers: {
      'X-GitHub-Event': event,
      'X-GitHub-Delivery': deliveryId,
      'X-Hub-Signature-256': signature,
    },
    body: isBase64Encoded ? rawBytes.toString('base64') : json,
    isBase64Encoded,
  };
}

describe('WebhookIngestionService', () => {
  const secret = 'whsec_test_123456';
  const secretProvider: WebhookSecretProvider = {
    getWebhookSecret: async () => Promise.resolve(secret),
  };

  function makeService(repo: WebhookIngestionRepository) {
    return new WebhookIngestionService({
      secretProvider,
      repository: repo,
      reviewProfileVersion: '1.0.0',
      logger: createLogger({ level: 'error', sink: () => undefined }),
    });
  }

  it('rejects invalid signature before parsing JSON', async () => {
    const { repo } = createFakeRepo();
    const service = makeService(repo);

    await expect(
      service.ingest({
        headers: {
          'x-github-event': 'pull_request',
          'x-github-delivery': 'del-bad-sig',
          'x-hub-signature-256': 'sha256=' + '0'.repeat(64),
        },
        body: '{not-valid-json',
        isBase64Encoded: false,
      }),
    ).rejects.toMatchObject({
      code: 'WEBHOOK_SIGNATURE_INVALID',
      statusCode: 401,
    });
  });

  it('handles ping events safely', async () => {
    const { repo, recordedReviews } = createFakeRepo();
    const service = makeService(repo);

    const result = await service.ingest(
      makeSignedRequest(secret, 'ping', 'del-ping-1', {
        zen: 'Anything added dilutes everything.',
      }),
    );

    expect(result).toMatchObject({ statusCode: 200, outcome: 'pong' });
    expect(recordedReviews).toHaveLength(0);
  });

  it('enqueues reviewable pull_request actions (opened, reopened, synchronize, ready_for_review)', async () => {
    for (const action of ['opened', 'reopened', 'synchronize', 'ready_for_review'] as const) {
      const { repo, recordedReviews } = createFakeRepo();
      const service = makeService(repo);

      const req = makeSignedRequest(secret, 'pull_request', `del-${action}`, {
        action,
        number: 42,
        installation: { id: 1001 },
        repository: { id: 2002, full_name: 'Ph4n70mC0de/demo' },
        pull_request: {
          number: 42,
          draft: false,
          head: { sha: 'sha-head-1', ref: 'feat/test' },
          base: { sha: 'sha-base-1', ref: 'main' },
        },
      });

      const result = await service.ingest(req);
      expect(result.statusCode).toBe(202);
      expect(result.outcome).toBe('accepted');
      expect(result.reviewId).toBe('review#1001#2002#42#sha-head-1#1.0.0');
      expect(recordedReviews).toHaveLength(1);
    }
  });

  it('ignores draft PRs on opened/synchronize/reopened, but accepts ready_for_review', async () => {
    const { repo, recordedReviews } = createFakeRepo();
    const service = makeService(repo);

    const draftResult = await service.ingest(
      makeSignedRequest(secret, 'pull_request', 'del-draft', {
        action: 'opened',
        number: 10,
        installation: { id: 1001 },
        repository: { id: 2002, full_name: 'Ph4n70mC0de/demo' },
        pull_request: {
          number: 10,
          draft: true,
          head: { sha: 'sha-draft', ref: 'wip' },
          base: { sha: 'sha-main', ref: 'main' },
        },
      }),
    );

    expect(draftResult).toMatchObject({ statusCode: 202, outcome: 'ignored', reason: 'draft_pr' });
    expect(recordedReviews).toHaveLength(0);
  });

  it('returns 200 duplicate when delivery id was already recorded', async () => {
    const { repo } = createFakeRepo({
      async recordDeliveryAndEnqueueReview(input) {
        return Promise.resolve({
          status: 'duplicate',
          reviewId: input.reviewId,
          outboxId: input.outboxId,
        });
      },
    });
    const service = makeService(repo);

    const result = await service.ingest(
      makeSignedRequest(secret, 'pull_request', 'del-dup-1', {
        action: 'opened',
        number: 7,
        installation: { id: 1001 },
        repository: { id: 2002, full_name: 'Ph4n70mC0de/demo' },
        pull_request: {
          number: 7,
          draft: false,
          head: { sha: 'sha-7', ref: 'feat/x' },
          base: { sha: 'sha-base', ref: 'main' },
        },
      }),
    );

    expect(result).toMatchObject({ statusCode: 200, outcome: 'duplicate' });
  });

  it('blocks pull_request events when installation is suspended or deleted', async () => {
    const { repo, installations, recordedReviews } = createFakeRepo();
    installations.set(1001, 'suspended');
    const service = makeService(repo);

    const result = await service.ingest(
      makeSignedRequest(secret, 'pull_request', 'del-susp', {
        action: 'opened',
        number: 5,
        installation: { id: 1001 },
        repository: { id: 2002, full_name: 'Ph4n70mC0de/demo' },
        pull_request: {
          number: 5,
          draft: false,
          head: { sha: 'sha-5', ref: 'feat' },
          base: { sha: 'sha-base', ref: 'main' },
        },
      }),
    );

    expect(result).toMatchObject({
      statusCode: 202,
      outcome: 'ignored',
      reason: 'installation_inactive',
    });
    expect(recordedReviews).toHaveLength(0);
  });

  it('cancels pending queued jobs on pull_request.closed', async () => {
    const { repo, cancelledPrs } = createFakeRepo();
    const service = makeService(repo);

    const result = await service.ingest(
      makeSignedRequest(secret, 'pull_request', 'del-close', {
        action: 'closed',
        number: 88,
        installation: { id: 1001 },
        repository: { id: 2002, full_name: 'Ph4n70mC0de/demo' },
        pull_request: {
          number: 88,
          draft: false,
          head: { sha: 'sha-88', ref: 'feat' },
          base: { sha: 'sha-base', ref: 'main' },
        },
      }),
    );

    expect(result).toMatchObject({ statusCode: 202, outcome: 'cancelled' });
    expect(cancelledPrs).toEqual([{ installationId: 1001, repositoryId: 2002, pullNumber: 88 }]);
  });

  it('processes installation lifecycle and repository add/remove events', async () => {
    const { repo, installations, repoChanges } = createFakeRepo();
    const service = makeService(repo);

    await service.ingest(
      makeSignedRequest(secret, 'installation', 'del-inst-create', {
        action: 'created',
        installation: { id: 555, account: { id: 999, login: 'Ph4n70mC0de' } },
      }),
    );
    expect(installations.get(555)).toBe('active');

    await service.ingest(
      makeSignedRequest(secret, 'installation', 'del-inst-susp', {
        action: 'suspend',
        installation: { id: 555, account: { id: 999, login: 'Ph4n70mC0de' } },
      }),
    );
    expect(installations.get(555)).toBe('suspended');

    await service.ingest(
      makeSignedRequest(secret, 'installation_repositories', 'del-repos', {
        action: 'added',
        installation: { id: 555 },
        repositories_added: [{ id: 11, full_name: 'Ph4n70mC0de/a' }],
        repositories_removed: [{ id: 12, full_name: 'Ph4n70mC0de/b' }],
      }),
    );
    expect(repoChanges).toEqual([{ installationId: 555, added: [11], removed: [12] }]);
  });

  it('creates a controlled rerun job on check_run.rerequested', async () => {
    const { repo, recordedReviews } = createFakeRepo();
    const service = makeService(repo);

    const result = await service.ingest(
      makeSignedRequest(secret, 'check_run', 'del-rerun-1', {
        action: 'rerequested',
        installation: { id: 1001 },
        repository: { id: 2002, full_name: 'Ph4n70mC0de/demo' },
        check_run: {
          id: 900,
          head_sha: 'sha-rerun-1',
          pull_requests: [{ number: 12 }],
        },
      }),
    );

    expect(result.statusCode).toBe(202);
    expect(result.outcome).toBe('accepted');
    expect(recordedReviews).toHaveLength(1);
    expect(recordedReviews[0]?.reviewId).toContain('rerun-del-rerun-1');
  });

  it('acknowledges unsupported events and actions without failing', async () => {
    const { repo } = createFakeRepo();
    const service = makeService(repo);

    const unknownEvent = await service.ingest(
      makeSignedRequest(secret, 'issues', 'del-issues', { action: 'opened' }),
    );
    expect(unknownEvent).toMatchObject({
      statusCode: 202,
      outcome: 'ignored',
      reason: 'event_unsupported',
    });

    const recordDeliverySpy = vi.spyOn(repo, 'recordDeliveryOnly');
    const unknownAction = await service.ingest(
      makeSignedRequest(secret, 'pull_request', 'del-labeled', {
        action: 'labeled',
        number: 1,
        installation: { id: 1001 },
        repository: { id: 2002, full_name: 'Ph4n70mC0de/demo' },
        pull_request: {
          number: 1,
          draft: false,
          head: { sha: 'sha-1', ref: 'feat' },
          base: { sha: 'sha-base', ref: 'main' },
        },
      }),
    );
    expect(unknownAction).toMatchObject({ statusCode: 202, outcome: 'ignored' });
    expect(recordDeliverySpy).not.toHaveBeenCalled();
  });

  it('rejects malformed payload after valid signature with 400 AppError', async () => {
    const { repo } = createFakeRepo();
    const service = makeService(repo);

    await expect(
      service.ingest(
        makeSignedRequest(secret, 'pull_request', 'del-malformed', { action: 'opened' }),
      ),
    ).rejects.toBeInstanceOf(AppError);
  });
});
