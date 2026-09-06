import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { verifyWebhookSignature } from '@acrb/github-client';
import { jobKey, parseJobMessage } from '@acrb/schemas';
import type { JobMessage } from '@acrb/schemas';
import type { JobStore, ReviewJobQueue } from '@acrb/review-domain';
import type { Logger } from '@acrb/observability';
import { normalizePullRequestEvent } from './event-normalizer.js';

/**
 * Webhook receiver (Phases 1–3).
 *
 * Responsibilities: strict request-shape validation, size limits, webhook
 * signature verification, pull-request event normalization, idempotent job
 * creation, and queue enqueueing. The handler never performs review work —
 * it only validates, persists job state, and acknowledges.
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
  /** Durable job persistence; required for event processing. */
  jobStore: JobStore;
  /** Transport to workers; required for event processing. */
  queue: ReviewJobQueue;
  /** Injectable clock for tests. */
  now?: () => Date;
}

/**
 * Handles one webhook request: verify, normalize, create the job
 * idempotently, enqueue once, acknowledge fast.
 */
export async function handleWebhookEvent(
  event: unknown,
  log: Logger,
  options: WebhookHandlerOptions,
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

  const normalized = normalizePullRequestEvent(eventName, payload);
  if (!normalized.accepted) {
    log.info({ event: eventName, deliveryId, reason: normalized.reason }, 'webhook ignored');
    return jsonResponse(202, {
      received: true,
      deliveryId,
      ignored: true,
      reason: normalized.reason,
    });
  }

  const { event: pr } = normalized;
  const now = (options.now ?? (() => new Date()))().toISOString();
  const key = jobKey({
    installationId: pr.installationId,
    repositoryId: pr.repositoryId,
    pullRequestNumber: pr.pullRequestNumber,
    headSha: pr.headSha,
  });

  const { job, created } = await options.jobStore.createJobIfAbsent(
    {
      jobId: randomUUID(),
      jobKey: key,
      installationId: pr.installationId,
      repositoryId: pr.repositoryId,
      repositoryFullName: pr.repositoryFullName,
      pullRequestNumber: pr.pullRequestNumber,
      headSha: pr.headSha,
      lastDeliveryId: deliveryId,
    },
    now,
  );

  if (!created) {
    // Duplicate delivery for a commit already under review: converge on the
    // existing job instead of queueing a second review.
    log.info(
      { event: eventName, deliveryId, jobId: job.jobId, key },
      'duplicate delivery; job already exists',
    );
    return jsonResponse(202, { received: true, deliveryId, jobId: job.jobId, deduplicated: true });
  }

  const message: JobMessage = {
    jobId: job.jobId,
    installationId: pr.installationId,
    repositoryId: pr.repositoryId,
    pullRequestNumber: pr.pullRequestNumber,
    headSha: pr.headSha,
    submittedAt: now,
  };
  const validMessage = parseJobMessage(message);

  await options.jobStore.transitionState(job.jobId, 'RECEIVED', 'QUEUED', now);
  await options.queue.send(validMessage);

  log.info(
    { event: eventName, deliveryId, action: normalized.event.action, jobId: job.jobId, key },
    'webhook accepted; review job queued',
  );
  return jsonResponse(202, { received: true, deliveryId, jobId: job.jobId });
}
