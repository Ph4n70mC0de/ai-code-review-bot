import { describe, expect, it } from 'vitest';
import {
  MAX_WEBHOOK_BODY_BYTES,
  computeGitHubSignature256,
  decodeRawWebhookBody,
  verifyGitHubWebhookSignature,
} from '../../../../src/application/webhook/signature.js';
import { AppError } from '../../../../src/shared/errors.js';

describe('webhook signature verification and raw body decoding', () => {
  const secret = 'test-webhook-secret-value';

  it('decodes plain UTF-8 and base64-encoded API Gateway bodies accurately', () => {
    const payload = '{"action":"opened","number":42}';
    const plainBytes = decodeRawWebhookBody(payload, false);
    expect(plainBytes.toString('utf8')).toBe(payload);

    const base64Body = Buffer.from(payload, 'utf8').toString('base64');
    const decodedBytes = decodeRawWebhookBody(base64Body, true);
    expect(decodedBytes.toString('utf8')).toBe(payload);
    expect(Buffer.compare(plainBytes, decodedBytes)).toBe(0);
  });

  it('rejects missing or empty webhook bodies and oversized payloads', () => {
    expect(() => decodeRawWebhookBody(undefined, false)).toThrow(AppError);
    expect(() => decodeRawWebhookBody('', false)).toThrow(AppError);

    const oversized = 'a'.repeat(MAX_WEBHOOK_BODY_BYTES + 1);
    try {
      decodeRawWebhookBody(oversized, false);
      expect.unreachable('Expected oversized body error');
    } catch (error) {
      expect(error).toBeInstanceOf(AppError);
      expect((error as AppError).statusCode).toBe(413);
    }
  });

  it('verifies valid HMAC-SHA256 signatures and rejects invalid ones', () => {
    const rawBody = Buffer.from('{"zen":"Keep it logically awesome."}', 'utf8');
    const signature = computeGitHubSignature256(rawBody, secret);

    expect(signature.startsWith('sha256=')).toBe(true);
    expect(verifyGitHubWebhookSignature(rawBody, signature, secret)).toBe(true);

    // Tampered body
    expect(
      verifyGitHubWebhookSignature(Buffer.from('{"zen":"Tampered"}', 'utf8'), signature, secret),
    ).toBe(false);

    // Wrong digest same length
    const wrongSig = `sha256=${'0'.repeat(64)}`;
    expect(verifyGitHubWebhookSignature(rawBody, wrongSig, secret)).toBe(false);

    // Missing prefix / wrong length / undefined / empty secret
    expect(verifyGitHubWebhookSignature(rawBody, signature.replace('sha256=', ''), secret)).toBe(
      false,
    );
    expect(verifyGitHubWebhookSignature(rawBody, 'sha256=deadbeef', secret)).toBe(false);
    expect(verifyGitHubWebhookSignature(rawBody, undefined, secret)).toBe(false);
    expect(verifyGitHubWebhookSignature(rawBody, signature, '')).toBe(false);
  });
});
