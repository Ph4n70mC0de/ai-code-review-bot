import { z } from 'zod';
import { jobKey, parseJobMessage } from '@acrb/schemas';
import type { Logger } from '@acrb/observability';

/**
 * Review worker skeleton (Phase 1).
 *
 * Consumes SQS batch events and reports per-message failures using the partial
 * batch response format, so one poison message never blocks its batch. The
 * review pipeline itself (context building, analyzers, AI engine, publishing)
 * lands in Phases 4–8; the handler is structured so those stages slot into
 * `processJob` without changing the queue contract.
 */

const SqsEventSchema = z.object({
  Records: z
    .array(
      z.object({
        messageId: z.string(),
        body: z.string(),
      }),
    )
    .min(1),
});

export interface BatchResult {
  /** SQS partial batch response: messageIds that must be retried. */
  batchItemFailures: { itemIdentifier: string }[];
}

export async function handleQueueEvent(event: unknown, log: Logger): Promise<BatchResult> {
  const parsedEvent = SqsEventSchema.safeParse(event);
  if (!parsedEvent.success) {
    log.error({ issues: parsedEvent.error.issues.length }, 'discarded malformed queue event');
    // A malformed event cannot be mapped to message ids; SQS will redeliver
    // and eventually route it to the dead-letter queue.
    return { batchItemFailures: [] };
  }

  const batchItemFailures: { itemIdentifier: string }[] = [];

  for (const record of parsedEvent.data.Records) {
    try {
      let raw: unknown;
      try {
        raw = JSON.parse(record.body);
      } catch {
        throw new Error('message body is not valid JSON');
      }

      const job = parseJobMessage(raw);
      await processJob(job, log);
    } catch (error) {
      log.error(
        { messageId: record.messageId, error: (error as Error).message },
        'job processing failed; will retry',
      );
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures };
}

/**
 * Runs one review job. Currently a no-op acceptance stage; each phase of the
 * pipeline extends this function.
 */
async function processJob(job: ReturnType<typeof parseJobMessage>, log: Logger): Promise<void> {
  log.info({ jobId: job.jobId, key: jobKey(job) }, 'review job accepted');
}
