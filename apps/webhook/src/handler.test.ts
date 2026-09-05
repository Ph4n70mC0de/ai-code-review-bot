import { Writable } from 'node:stream';
import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createLogger, type Logger } from '@acrb/observability';
import { handleWebhookEvent, MAX_BODY_BYTES } from './handler.js';

function silentLog(): Logger {
  return createLogger({ level: 'silent', destination: new Writable() });
}

function prEventBody(): string {
  return JSON.stringify({
    action: 'opened',
    pull_request: { number: 1 },
    repository: { id: 98765 },
  });
}

const baseHeaders = {
  'x-github-event': 'pull_request',
  'x-github-delivery': '72d3162e-cc78-11e3-81ab-4c9367dc0958',
};

describe('handleWebhookEvent', () => {
  it('accepts a valid pull_request event', async () => {
    const result = await handleWebhookEvent(
      { headers: baseHeaders, body: prEventBody() },
      silentLog(),
    );
    expect(result.statusCode).toBe(202);
    expect(JSON.parse(result.body)).toMatchObject({ received: true });
  });

  it('decodes base64-encoded bodies', async () => {
    const result = await handleWebhookEvent(
      {
        headers: baseHeaders,
        body: Buffer.from(prEventBody()).toString('base64'),
        isBase64Encoded: true,
      },
      silentLog(),
    );
    expect(result.statusCode).toBe(202);
  });

  it('rejects a non-GitHub request missing event headers', async () => {
    const result = await handleWebhookEvent({ headers: {}, body: '{}' }, silentLog());
    expect(result.statusCode).toBe(400);
  });

  it('rejects invalid JSON bodies', async () => {
    const result = await handleWebhookEvent(
      { headers: baseHeaders, body: '{not json' },
      silentLog(),
    );
    expect(result.statusCode).toBe(400);
  });

  it('rejects empty bodies', async () => {
    const result = await handleWebhookEvent({ headers: baseHeaders, body: null }, silentLog());
    expect(result.statusCode).toBe(400);
  });

  it('rejects oversized payloads', async () => {
    const result = await handleWebhookEvent(
      { headers: baseHeaders, body: 'x'.repeat(MAX_BODY_BYTES + 1) },
      silentLog(),
    );
    expect(result.statusCode).toBe(413);
  });

  it('rejects a malformed request envelope', async () => {
    const result = await handleWebhookEvent({ unexpected: true }, silentLog());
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
    );

    expect(JSON.stringify(logged)).not.toContain(signature);
  });

  describe('with a configured webhook secret', () => {
    const secret = 'unit-test-webhook-secret';
    const options = { webhookSecret: secret };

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
