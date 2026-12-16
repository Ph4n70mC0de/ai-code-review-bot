import { describe, expect, it } from 'vitest';
import { computeGitHubSignature256 } from '../../../src/application/webhook/signature.js';
import { runEndpointSmokeCheck, type SmokeFetch } from '../../../scripts/smoke-check-endpoint.js';

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('runEndpointSmokeCheck', () => {
  it('rejects invalid or non-HTTPS remote base URLs', async () => {
    const fakeFetch: SmokeFetch = () => Promise.resolve(jsonResponse(200, { status: 'ok' }));

    await expect(
      runEndpointSmokeCheck({
        baseUrl: 'http://api.example.com',
        fetchFn: fakeFetch,
      }),
    ).rejects.toThrow(/https/i);

    await expect(
      runEndpointSmokeCheck({
        baseUrl: 'not-a-url',
        fetchFn: fakeFetch,
      }),
    ).rejects.toThrow(/invalid/i);
  });

  it('passes health, unsigned 401, and forged signature 401 checks without a webhook secret', async () => {
    const requests: Array<{ url: string; method: string; headers: Record<string, string> }> = [];
    const fakeFetch: SmokeFetch = (url, init) => {
      const headersRecord: Record<string, string> = {};
      if (init?.headers) {
        const hdrs = new Headers(init.headers);
        hdrs.forEach((value, key) => {
          headersRecord[key.toLowerCase()] = value;
        });
      }
      requests.push({
        url: String(url),
        method: init?.method ?? 'GET',
        headers: headersRecord,
      });

      if (String(url).endsWith('/health')) {
        return Promise.resolve(jsonResponse(200, { status: 'ok' }));
      }

      return Promise.resolve(jsonResponse(401, { error: 'WEBHOOK_SIGNATURE_INVALID' }));
    };

    const result = await runEndpointSmokeCheck({
      baseUrl: 'https://abc123.execute-api.us-east-1.amazonaws.com/',
      fetchFn: fakeFetch,
    });

    expect(result.ok).toBe(true);
    expect(result.baseUrl).toBe('https://abc123.execute-api.us-east-1.amazonaws.com');
    expect(result.checks.map((c) => c.name)).toEqual([
      'health_check',
      'unsigned_webhook_rejected',
      'forged_signature_rejected',
    ]);
    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      'GET https://abc123.execute-api.us-east-1.amazonaws.com/health',
      'POST https://abc123.execute-api.us-east-1.amazonaws.com/webhooks/github',
      'POST https://abc123.execute-api.us-east-1.amazonaws.com/webhooks/github',
    ]);
    expect(requests[1]?.headers['x-hub-signature-256']).toBeUndefined();
    expect(requests[2]?.headers['x-hub-signature-256']).toMatch(/^sha256=/);
  });

  it('verifies signed GitHub ping delivery and never echoes the webhook secret', async () => {
    const secret = 'super-secret-smoke-key-987654';
    const fakeFetch: SmokeFetch = (url, init) => {
      if (String(url).endsWith('/health')) {
        return Promise.resolve(jsonResponse(200, { status: 'ok' }));
      }

      const hdrs = new Headers(init?.headers);
      const signature = hdrs.get('x-hub-signature-256') ?? undefined;
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      const expectedSig = computeGitHubSignature256(Buffer.from(bodyStr, 'utf8'), secret);

      if (signature === expectedSig) {
        return Promise.resolve(
          jsonResponse(200, {
            outcome: 'pong',
            deliveryId: hdrs.get('x-github-delivery') ?? 'unknown',
          }),
        );
      }

      return Promise.resolve(jsonResponse(401, { error: 'WEBHOOK_SIGNATURE_INVALID' }));
    };

    const result = await runEndpointSmokeCheck({
      baseUrl: 'http://127.0.0.1:3000',
      webhookSecret: secret,
      fetchFn: fakeFetch,
    });

    expect(result.ok).toBe(true);
    expect(result.checks.map((c) => c.name)).toEqual([
      'health_check',
      'unsigned_webhook_rejected',
      'forged_signature_rejected',
      'signed_ping_accepted',
    ]);
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  it('reports failure when /health returns unhealthy status or non-200', async () => {
    const fakeFetch: SmokeFetch = () => Promise.resolve(jsonResponse(503, { status: 'degraded' }));

    const result = await runEndpointSmokeCheck({
      baseUrl: 'https://staging.example.com',
      fetchFn: fakeFetch,
    });

    expect(result.ok).toBe(false);
    expect(result.checks[0]?.ok).toBe(false);
    expect(result.checks[0]?.statusCode).toBe(503);
  });

  it('reports failure when signed ping does not return 200 pong', async () => {
    const secret = 'valid-secret';
    const fakeFetch: SmokeFetch = (url, init) => {
      if (String(url).endsWith('/health')) {
        return Promise.resolve(jsonResponse(200, { status: 'ok' }));
      }
      const hdrs = new Headers(init?.headers);
      const sig = hdrs.get('x-hub-signature-256') ?? '';
      const bodyStr = typeof init?.body === 'string' ? init.body : '';
      if (sig === computeGitHubSignature256(Buffer.from(bodyStr, 'utf8'), secret)) {
        return Promise.resolve(jsonResponse(500, { error: 'INTERNAL' }));
      }
      return Promise.resolve(jsonResponse(401, { error: 'WEBHOOK_SIGNATURE_INVALID' }));
    };

    const result = await runEndpointSmokeCheck({
      baseUrl: 'https://staging.example.com',
      webhookSecret: secret,
      fetchFn: fakeFetch,
    });

    expect(result.ok).toBe(false);
    const pingCheck = result.checks.find((c) => c.name === 'signed_ping_accepted');
    expect(pingCheck?.ok).toBe(false);
    expect(pingCheck?.statusCode).toBe(500);
  });
});
