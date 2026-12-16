import { createHmac, timingSafeEqual } from 'node:crypto';
import { AppError } from '../../shared/errors.js';

export const MAX_WEBHOOK_BODY_BYTES = 1_048_576; // 1 MiB

/**
 * Decodes the exact raw request body bytes from API Gateway HTTP API,
 * enforcing a maximum payload byte limit prior to HMAC verification.
 */
export function decodeRawWebhookBody(
  body: string | undefined,
  isBase64Encoded = false,
  maxBytes: number = MAX_WEBHOOK_BODY_BYTES,
): Buffer {
  if (body === undefined || body.length === 0) {
    throw new AppError({
      code: 'WEBHOOK_SIGNATURE_INVALID',
      message: 'Webhook request body is required.',
      statusCode: 400,
    });
  }

  const rawBuffer = isBase64Encoded ? Buffer.from(body, 'base64') : Buffer.from(body, 'utf8');

  if (rawBuffer.byteLength === 0) {
    throw new AppError({
      code: 'WEBHOOK_SIGNATURE_INVALID',
      message: 'Webhook request body is empty.',
      statusCode: 400,
    });
  }

  if (rawBuffer.byteLength > maxBytes) {
    throw new AppError({
      code: 'WEBHOOK_SIGNATURE_INVALID',
      message: 'Webhook payload exceeds maximum allowed size.',
      statusCode: 413,
    });
  }

  return rawBuffer;
}

/**
 * Computes GitHub's `X-Hub-Signature-256` HMAC-SHA256 header value.
 */
export function computeGitHubSignature256(rawBody: Buffer, secret: string): string {
  const digest = createHmac('sha256', secret).update(rawBody).digest('hex');
  return `sha256=${digest}`;
}

/**
 * Verifies a GitHub webhook signature against exact raw request bytes using timing-safe comparison.
 */
export function verifyGitHubWebhookSignature(
  rawBody: Buffer,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader || secret.length === 0 || !signatureHeader.startsWith('sha256=')) {
    return false;
  }

  const expected = computeGitHubSignature256(rawBody, secret);
  const expectedBuf = Buffer.from(expected, 'utf8');
  const actualBuf = Buffer.from(signatureHeader, 'utf8');

  if (expectedBuf.length !== actualBuf.length) {
    return false;
  }

  return timingSafeEqual(expectedBuf, actualBuf);
}
