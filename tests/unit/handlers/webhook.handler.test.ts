import { describe, expect, it } from 'vitest';
import type { WebhookIngestionRepository } from '../../../src/application/webhook/ports.js';
import { computeGitHubSignature256 } from '../../../src/application/webhook/signature.js';
import { WebhookIngestionService } from '../../../src/application/webhook/webhook-ingestion.service.js';
import { createWebhookHandler } from '../../../src/handlers/webhook.handler.js';
import { createLogger } from '../../../src/shared/logger.js';

function createStubRepo(duplicate = false): WebhookIngestionRepository {
  return {
    async getInstallationStatus() {
      return Promise.resolve('active');
    },
    async upsertInstallation() {
      return Promise.resolve();
    },
    async updateInstallationRepositories() {
      return Promise.resolve();
    },
    async recordDeliveryOnly() {
      return Promise.resolve(duplicate ? 'duplicate' : 'recorded');
    },
    async recordDeliveryAndEnqueueReview(input) {
      return Promise.resolve({
        status: duplicate ? 'duplicate' : 'created',
        reviewId: input.reviewId,
        outboxId: input.outboxId,
      });
    },
    async cancelPendingJobsForPullRequest() {
      return Promise.resolve(0);
    },
  };
}

describe('webhook handler', () => {
  const secret = 'test-handler-secret';

  function buildHandler(duplicate = false) {
    const ingestionService = new WebhookIngestionService({
      secretProvider: { getWebhookSecret: async () => Promise.resolve(secret) },
      repository: createStubRepo(duplicate),
      reviewProfileVersion: '1.0.0',
      logger: createLogger({ level: 'error', sink: () => undefined }),
      correlationIdFactory: () => 'corr-fixed-1',
    });

    return createWebhookHandler({ ingestionService });
  }

  it('returns 200 ok on GET /health without exposing internal details', async () => {
    const handler = buildHandler();
    const response = await handler({
      rawPath: '/health',
      requestContext: { http: { method: 'GET', path: '/health' } },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('application/json');
    expect(JSON.parse(response.body)).toEqual({ status: 'ok' });
  });

  it('returns 202 accepted for valid signed POST /webhooks/github (including base64 bodies)', async () => {
    const handler = buildHandler();
    const payload = JSON.stringify({
      action: 'opened',
      number: 15,
      installation: { id: 10 },
      repository: { id: 20, full_name: 'Ph4n70mC0de/demo' },
      pull_request: {
        number: 15,
        draft: false,
        head: { sha: 'head15', ref: 'feat/x' },
        base: { sha: 'base15', ref: 'main' },
      },
    });
    const sig = computeGitHubSignature256(Buffer.from(payload, 'utf8'), secret);

    const response = await handler({
      rawPath: '/webhooks/github',
      requestContext: { http: { method: 'POST', path: '/webhooks/github' } },
      headers: {
        'X-GitHub-Event': 'pull_request',
        'X-GitHub-Delivery': 'del-15',
        'X-Hub-Signature-256': sig,
      },
      body: Buffer.from(payload, 'utf8').toString('base64'),
      isBase64Encoded: true,
    });

    expect(response.statusCode).toBe(202);
    expect(JSON.parse(response.body)).toEqual({
      outcome: 'accepted',
      correlation_id: 'corr-fixed-1',
      delivery_id: 'del-15',
      review_id: 'review#10#20#15#head15#1.0.0',
    });
  });

  it('returns 200 duplicate when delivery was already recorded', async () => {
    const handler = buildHandler(true);
    const payload = JSON.stringify({
      action: 'opened',
      number: 15,
      installation: { id: 10 },
      repository: { id: 20, full_name: 'Ph4n70mC0de/demo' },
      pull_request: {
        number: 15,
        draft: false,
        head: { sha: 'head15', ref: 'feat/x' },
        base: { sha: 'base15', ref: 'main' },
      },
    });
    const sig = computeGitHubSignature256(Buffer.from(payload, 'utf8'), secret);

    const response = await handler({
      rawPath: '/webhooks/github',
      requestContext: { http: { method: 'POST', path: '/webhooks/github' } },
      headers: {
        'X-GitHub-Event': 'pull_request',
        'X-GitHub-Delivery': 'del-15',
        'X-Hub-Signature-256': sig,
      },
      body: payload,
      isBase64Encoded: false,
    });

    expect(response.statusCode).toBe(200);
    expect(JSON.parse(response.body)).toMatchObject({
      outcome: 'duplicate',
      delivery_id: 'del-15',
    });
  });

  it('returns 401 sanitized payload on invalid signature', async () => {
    const handler = buildHandler();
    const response = await handler({
      rawPath: '/webhooks/github',
      requestContext: { http: { method: 'POST', path: '/webhooks/github' } },
      headers: {
        'X-GitHub-Event': 'pull_request',
        'X-GitHub-Delivery': 'del-bad',
        'X-Hub-Signature-256': 'sha256=' + 'f'.repeat(64),
      },
      body: '{"action":"opened"}',
      isBase64Encoded: false,
    });

    expect(response.statusCode).toBe(401);
    expect(JSON.parse(response.body)).toEqual({
      code: 'WEBHOOK_SIGNATURE_INVALID',
      message: 'Invalid webhook signature.',
    });
  });
});
