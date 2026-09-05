import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyWebhookSignature } from './signature.js';

const secret = 'webhook-secret-value';

function sign(payload: string, key = secret): string {
  return `sha256=${createHmac('sha256', key).update(payload).digest('hex')}`;
}

describe('verifyWebhookSignature', () => {
  const payload = Buffer.from('{"action":"opened"}');

  it('accepts a valid signature', () => {
    expect(verifyWebhookSignature(payload, sign(payload.toString()), secret)).toBe(true);
  });

  it('rejects a tampered payload', () => {
    expect(verifyWebhookSignature(payload, sign('{"action":"closed"}'), secret)).toBe(false);
  });

  it('rejects a signature made with the wrong secret', () => {
    expect(verifyWebhookSignature(payload, sign(payload.toString(), 'other'), secret)).toBe(false);
  });

  it('rejects a missing header', () => {
    expect(verifyWebhookSignature(payload, undefined, secret)).toBe(false);
  });

  it('rejects a header without the sha256= prefix', () => {
    expect(verifyWebhookSignature(payload, 'deadbeef', secret)).toBe(false);
  });

  it('rejects a truncated signature (length mismatch, no throw)', () => {
    expect(verifyWebhookSignature(payload, 'sha256=abcd', secret)).toBe(false);
  });
});
