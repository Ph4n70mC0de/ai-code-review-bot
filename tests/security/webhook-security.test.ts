import { describe, expect, it } from 'vitest';
import type { WebhookIngestionRepository } from '../../src/application/webhook/ports.js';
import {
  MAX_WEBHOOK_BODY_BYTES,
  computeGitHubSignature256,
} from '../../src/application/webhook/signature.js';
import { WebhookIngestionService } from '../../src/application/webhook/webhook-ingestion.service.js';
import { createWebhookHandler } from '../../src/handlers/webhook.handler.js';
import { createLogger } from '../../src/shared/logger.js';

function createInMemoryWebhookRepo(): {
  repo: WebhookIngestionRepository;
  deliveries: Set<string>;
  jobs: Map<string, unknown>;
} {
  const deliveries = new Set<string>();
  const jobs = new Map<string, unknown>();

  const repo: WebhookIngestionRepository = {
    async getInstallationStatus() {
      return Promise.resolve('active');
    },
    async upsertInstallation() {
      return Promise.resolve();
    },
    async updateInstallationRepositories() {
      return Promise.resolve();
    },
    async recordDeliveryOnly(input) {
      if (deliveries.has(input.deliveryId)) {
        return Promise.resolve('duplicate');
      }
      deliveries.add(input.deliveryId);
      return Promise.resolve('recorded');
    },
    async recordDeliveryAndEnqueueReview(input) {
      if (deliveries.has(input.deliveryId)) {
        return Promise.resolve({
          status: 'duplicate',
          reviewId: input.reviewId,
          outboxId: input.outboxId,
        });
      }
      deliveries.add(input.deliveryId);
      jobs.set(input.reviewId, input);
      return Promise.resolve({
        status: 'created',
        reviewId: input.reviewId,
        outboxId: input.outboxId,
      });
    },
    async cancelPendingJobsForPullRequest() {
      return Promise.resolve(0);
    },
  };

  return { repo, deliveries, jobs };
}

describe('webhook security and replay suite', () => {
  const secret = 'whsec_super_secret_token_value_12345';

  it('prevents replay duplicates, blocks forged/tampered payloads, rejects >1MiB payloads, and never logs secrets', async () => {
    const logs: string[] = [];
    const { repo, jobs } = createInMemoryWebhookRepo();
    const service = new WebhookIngestionService({
      secretProvider: { getWebhookSecret: async () => Promise.resolve(secret) },
      repository: repo,
      reviewProfileVersion: '1.0.0',
      logger: createLogger({
        level: 'debug',
        sink: (line) => {
          logs.push(line);
        },
      }),
    });

    const handler = createWebhookHandler({ ingestionService: service });

    const payload = JSON.stringify({
      action: 'opened',
      number: 99,
      installation: { id: 100 },
      repository: { id: 200, full_name: 'Ph4n70mC0de/sec-test' },
      pull_request: {
        number: 99,
        draft: false,
        head: { sha: 'deadbeef99', ref: 'feat/sec' },
        base: { sha: 'cafebabe00', ref: 'main' },
      },
    });
    const rawBytes = Buffer.from(payload, 'utf8');
    const validSig = computeGitHubSignature256(rawBytes, secret);

    // 1. Forged signature + invalid JSON -> 401
    const forged = await handler({
      rawPath: '/webhooks/github',
      requestContext: { http: { method: 'POST', path: '/webhooks/github' } },
      headers: {
        'x-github-event': 'pull_request',
        'x-github-delivery': 'del-forged',
        'x-hub-signature-256': 'sha256=' + 'a'.repeat(64),
      },
      body: 'not-even-json',
      isBase64Encoded: false,
    });
    expect(forged.statusCode).toBe(401);

    // 2. Oversized body -> 413
    const oversizedBody = 'x'.repeat(MAX_WEBHOOK_BODY_BYTES + 10);
    const oversizedSig = computeGitHubSignature256(Buffer.from(oversizedBody, 'utf8'), secret);
    const oversizedRes = await handler({
      rawPath: '/webhooks/github',
      requestContext: { http: { method: 'POST', path: '/webhooks/github' } },
      headers: {
        'x-github-event': 'pull_request',
        'x-github-delivery': 'del-huge',
        'x-hub-signature-256': oversizedSig,
      },
      body: oversizedBody,
      isBase64Encoded: false,
    });
    expect(oversizedRes.statusCode).toBe(413);

    // 3. Base64-encoded valid delivery -> 202 and creates 1 job
    const first = await handler({
      rawPath: '/webhooks/github',
      requestContext: { http: { method: 'POST', path: '/webhooks/github' } },
      headers: {
        'x-github-event': 'pull_request',
        'x-github-delivery': 'del-valid-1',
        'x-hub-signature-256': validSig,
      },
      body: rawBytes.toString('base64'),
      isBase64Encoded: true,
    });
    expect(first.statusCode).toBe(202);
    expect(jobs.size).toBe(1);

    // 4. Replay of same delivery ID -> 200 duplicate, still only 1 job
    const replay = await handler({
      rawPath: '/webhooks/github',
      requestContext: { http: { method: 'POST', path: '/webhooks/github' } },
      headers: {
        'x-github-event': 'pull_request',
        'x-github-delivery': 'del-valid-1',
        'x-hub-signature-256': validSig,
      },
      body: payload,
      isBase64Encoded: false,
    });
    expect(replay.statusCode).toBe(200);
    expect(jobs.size).toBe(1);

    // 5. Verify logs never contain the webhook secret or raw signature
    const allLogs = logs.join('\n');
    expect(allLogs).not.toContain(secret);
    expect(allLogs).not.toContain(validSig);
  });
});
