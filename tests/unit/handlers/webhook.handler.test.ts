import { describe, expect, it } from 'vitest';
import { handler as webhookHandler } from '../../../src/handlers/webhook.handler.js';

describe('webhook handler Milestone B entrypoint', () => {
  it('returns 200 ok on GET /health without exposing internal details', async () => {
    const response = await webhookHandler({
      rawPath: '/health',
      requestContext: { http: { method: 'GET', path: '/health' } },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('application/json');
    expect(JSON.parse(response.body)).toEqual({ status: 'ok' });
  });

  it('returns 501 NOT_IMPLEMENTED on POST /webhooks/github before Milestone C', async () => {
    const response = await webhookHandler({
      rawPath: '/webhooks/github',
      requestContext: { http: { method: 'POST', path: '/webhooks/github' } },
    });

    expect(response.statusCode).toBe(501);
    expect(JSON.parse(response.body)).toEqual({
      code: 'NOT_IMPLEMENTED',
      message: 'Webhook processing will be enabled in Milestone C.',
    });
  });
});
