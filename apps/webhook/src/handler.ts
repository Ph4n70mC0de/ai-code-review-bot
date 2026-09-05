import { z } from 'zod';
import { verifyWebhookSignature } from '@acrb/github-client';
import type { Logger } from '@acrb/observability';

/**
 * Webhook receiver (Phases 1–2).
 *
 * Responsibilities: strict request-shape validation, size limits, webhook
 * signature verification when a secret is configured, and a fast
 * acknowledgement with structured logging. Event deduplication and queue
 * enqueueing arrive in Phase 3 at the marked extension point.
 */

/** GitHub caps webhook payloads well below this; reject anything larger. */
export const MAX_BODY_BYTES = 1024 * 1024;

const ApiGatewayEventSchema = z.object({
  headers: z.record(
    z.string(),
    z.union([z.string(), z.array(z.string()), z.undefined()]).optional(),
  ),
  body: z.string().nullable(),
  isBase64Encoded: z.boolean().optional(),
});

export interface WebhookResult {
  statusCode: number;
  body: string;
}

function getHeader(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const value = headers[name.toLowerCase()];
  if (Array.isArray(value)) {
    return value[0];
  }
  return value;
}

export function jsonResponse(statusCode: number, payload: Record<string, unknown>): WebhookResult {
  return { statusCode, body: JSON.stringify(payload) };
}

export interface WebhookHandlerOptions {
  /** When set, requests without a valid x-hub-signature-256 header are rejected with 401. */
  webhookSecret?: string;
}

/**
 * Handles one webhook request. Accepts an unknown event (Lambda/API Gateway
 * payloads arrive untyped at this boundary) and responds with a fast
 * acknowledgement once the request is verified and validated.
 */
export async function handleWebhookEvent(
  event: unknown,
  log: Logger,
  options: WebhookHandlerOptions = {},
): Promise<WebhookResult> {
  const parsedEvent = ApiGatewayEventSchema.safeParse(event);
  if (!parsedEvent.success) {
    log.warn({ issues: parsedEvent.error.issues.length }, 'rejected malformed request envelope');
    return jsonResponse(400, { error: 'malformed request' });
  }
  const { headers, body, isBase64Encoded } = parsedEvent.data;

  const eventName = getHeader(headers, 'x-github-event');
  const deliveryId = getHeader(headers, 'x-github-delivery');

  if (eventName === undefined || deliveryId === undefined) {
    log.warn('rejected request missing GitHub event headers');
    return jsonResponse(400, { error: 'missing GitHub event headers' });
  }

  if (body === null || body === '') {
    log.warn({ event: eventName, deliveryId }, 'rejected request with empty body');
    return jsonResponse(400, { error: 'empty body' });
  }

  const decoded = isBase64Encoded === true ? Buffer.from(body, 'base64').toString('utf8') : body;
  if (Buffer.byteLength(decoded, 'utf8') > MAX_BODY_BYTES) {
    log.warn({ event: eventName, deliveryId }, 'rejected oversized payload');
    return jsonResponse(413, { error: 'payload too large' });
  }

  // Signature verification runs against the exact bytes GitHub sent. The
  // header value itself is never logged.
  if (options.webhookSecret !== undefined) {
    const signature = getHeader(headers, 'x-hub-signature-256');
    const payloadBytes = Buffer.from(decoded, 'utf8');
    if (!verifyWebhookSignature(payloadBytes, signature, options.webhookSecret)) {
      log.warn({ event: eventName, deliveryId }, 'rejected request with invalid signature');
      return jsonResponse(401, { error: 'invalid signature' });
    }
  }

  let payload: unknown;
  try {
    payload = JSON.parse(decoded);
  } catch {
    log.warn({ event: eventName, deliveryId }, 'rejected request with invalid JSON body');
    return jsonResponse(400, { error: 'invalid JSON body' });
  }

  const action =
    typeof payload === 'object' && payload !== null && 'action' in payload
      ? String((payload as Record<string, unknown>)['action'])
      : undefined;

  log.info({ event: eventName, deliveryId, action }, 'webhook accepted');

  return jsonResponse(202, { received: true, deliveryId });
}
