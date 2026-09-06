import { Writable } from 'node:stream';
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createLogger, type Logger } from '@acrb/observability';
import { InMemoryJobStore, InMemoryQueue } from '@acrb/review-domain';
import { handleWebhookEvent, MAX_BODY_BYTES } from './handler.js';

const HEAD_SHA = '0f9a4b1e2c3d4e5f60718293a4b5c6d7e8f90a1b';

function silentLog(): Logger {
  return createLogger({ level: 'silent', destination: new Writable() });
}

function prEventBody(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    action: 'opened',
    number: 12,
    pull_request: { draft: false, head: { sha: HEAD_SHA } },
    repository: { id: 98765, full_name: 'octocat/hello-world' },
    installation: { id: 421 },
    ...overrides,
  });
}

const baseHeaders = {
  'x-github-event': 'pull_request',
  'x-github-delivery': '72d3162e-cc78-11e3-81ab-4c9367dc0958',
};

function handlerOptions(store = new InMemoryJobStore(), queue = new InMemoryQueue()) {
  return { jobStore: store, queue };
}

describe('handleWebhookEvent', () => {
  it('accepts a valid pull_request event and queues a review job', async () => {
    const store = new InMemoryJobStore();
    const queue = new InMemoryQueue();

    const result = await handleWebhookEvent(
      { headers: baseHeaders, body: prEventBody() },
      silentLog(),
      handlerOptions(store, queue),
    );

    expect(result.statusCode).toBe(202);
    const body = JSON.parse(result.body) as { jobId?: string; ignored?: boolean };
    expect(body.jobId).toBeDefined();

    expect(queue.messages).toHaveLength(1);
    expect(queue.messages[0]).toMatchObject({ installationId: 421, repositoryId: 98765 });

    const job = await store.getJobByKey(`421:98765:12:${HEAD_SHA}`);
    expect(job?.state).toBe('QUEUED');
  });

  it('converges duplicate deliveries on one job and does not re-enqueue', async () => {
    const store = new InMemoryJobStore();
    const queue = new InMemoryQueue();

    await handleWebhookEvent(
      { headers: baseHeaders, body: prEventBody() },
      silentLog(),
      handlerOptions(store, queue),
    );
    const second = await handleWebhookEvent(
      { headers: { ...baseHeaders, 'x-github-delivery': 'second-delivery' }, body: prEventBody() },
      silentLog(),
      handlerOptions(store, queue),
    );

    expect(queue.messages).toHaveLength(1);
    expect(JSON.parse(second.body)).toMatchObject({ deduplicated: true });
  });

  it('ignores non-reviewable actions with 202 and no job', async () => {
    const queue = new InMemoryQueue();
    const result = await handleWebhookEvent(
      { headers: baseHeaders, body: prEventBody({ action: 'labeled' }) },
      silentLog(),
      handlerOptions(new InMemoryJobStore(), queue),
    );
    expect(result.statusCode).toBe(202);
    expect(JSON.parse(result.body)).toMatchObject({ ignored: true, reason: /labeled/ });
    expect(queue.messages).toHaveLength(0);
  });

  it('ignores draft pull requests', async () => {
    const queue = new InMemoryQueue();
    const result = await handleWebhookEvent(
      {
        headers: baseHeaders,
        body: prEventBody({ pull_request: { draft: true, head: { sha: HEAD_SHA } } }),
      },
      silentLog(),
      handlerOptions(new InMemoryJobStore(), queue),
    );
    expect(JSON.parse(result.body)).toMatchObject({ ignored: true, reason: /draft/ });
    expect(queue.messages).toHaveLength(0);
  });

  it('ignores events other than pull_request', async () => {
    const result = await handleWebhookEvent(
      { headers: { ...baseHeaders, 'x-github-event': 'push' }, body: prEventBody() },
      silentLog(),
      handlerOptions(),
    );
    expect(JSON.parse(result.body)).toMatchObject({ ignored: true });
  });
  it('decodes base64-encoded bodies', async () => {
    const queue = new InMemoryQueue();
    const result = await handleWebhookEvent(
      {
        headers: baseHeaders,
        body: Buffer.from(prEventBody()).toString('base64'),
        isBase64Encoded: true,
      },
      silentLog(),
      handlerOptions(new InMemoryJobStore(), queue),
    );
    expect(result.statusCode).toBe(202);
    expect(queue.messages).toHaveLength(1);
  });

  it('rejects a non-GitHub request missing event headers', async () => {
    const result = await handleWebhookEvent(
      { headers: {}, body: '{}' },
      silentLog(),
      handlerOptions(),
    );
    expect(result.statusCode).toBe(400);
  });

  it('rejects invalid JSON bodies', async () => {
    const result = await handleWebhookEvent(
      { headers: baseHeaders, body: '{not json' },
      silentLog(),
      handlerOptions(),
    );
    expect(result.statusCode).toBe(400);
  });

  it('rejects empty bodies', async () => {
    const result = await handleWebhookEvent(
      { headers: baseHeaders, body: null },
      silentLog(),
      handlerOptions(),
    );
    expect(result.statusCode).toBe(400);
  });

  it('rejects oversized payloads', async () => {
    const result = await handleWebhookEvent(
      { headers: baseHeaders, body: 'x'.repeat(MAX_BODY_BYTES + 1) },
      silentLog(),
      handlerOptions(),
    );
    expect(result.statusCode).toBe(413);
  });

  it('rejects a malformed request envelope', async () => {
    const result = await handleWebhookEvent({ unexpected: true }, silentLog(), handlerOptions());
    expect(result.statusCode).toBe(400);
  });

  it('never logs the request signature', async () => {
    const logged: unknown[] = [];
    const stream = new Writable({
      write(chunk, _encoding, callback) {
        logged.push(JSON.parse(chunk.toString()) as unknown);
        callback();
      },
    });
    const log = createLogger({ level: 'info', destination: stream });

    const signature = 'sha256=abcdef0123456789deadbeef';
    await handleWebhookEvent(
      { headers: { ...baseHeaders, 'x-hub-signature-256': signature }, body: prEventBody() },
      log,
      handlerOptions(),
    );

    expect(JSON.stringify(logged)).not.toContain(signature);
  });

  describe('with a configured webhook secret', () => {
    const secret = 'unit-test-webhook-secret';
    const options = { ...handlerOptions(), webhookSecret: secret };

    it('accepts a request with a valid signature', async () => {
      const signature = `sha256=${createHmac('sha256', secret).update(prEventBody()).digest('hex')}`;
      const result = await handleWebhookEvent(
        { headers: { ...baseHeaders, 'x-hub-signature-256': signature }, body: prEventBody() },
        silentLog(),
        options,
      );
      expect(result.statusCode).toBe(202);
    });

    it('rejects a request with an invalid signature', async () => {
      const signature = `sha256=${createHmac('sha256', 'wrong-secret').update(prEventBody()).digest('hex')}`;
      const result = await handleWebhookEvent(
        { headers: { ...baseHeaders, 'x-hub-signature-256': signature }, body: prEventBody() },
        silentLog(),
        options,
      );
      expect(result.statusCode).toBe(401);
    });

    it('rejects a request missing the signature header entirely', async () => {
      const result = await handleWebhookEvent(
        { headers: baseHeaders, body: prEventBody() },
        silentLog(),
        options,
      );
      expect(result.statusCode).toBe(401);
    });
  });
});
