import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Verifies a GitHub webhook signature (x-hub-signature-256 header) against
 * the raw request payload using HMAC-SHA256 and a constant-time comparison.
 *
 * The payload must be the exact bytes GitHub sent — verify before any
 * re-encoding or mutation.
 *
 * Returns false for a missing header, a malformed header, or any mismatch.
 */
export function verifyWebhookSignature(
  payload: Buffer,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (signatureHeader === undefined || !signatureHeader.startsWith('sha256=')) {
    return false;
  }

  const provided = Buffer.from(signatureHeader.slice('sha256='.length), 'hex');
  const expected = createHmac('sha256', secret).update(payload).digest();

  if (provided.length !== expected.length) {
    return false;
  }

  return timingSafeEqual(provided, expected);
}
