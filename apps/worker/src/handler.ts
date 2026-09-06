import { z } from 'zod';
import { parseJobMessage } from '@acrb/schemas';
import type { Logger } from '@acrb/observability';
import type { JobStore } from '@acrb/review-domain';

/**
 * Review worker (Phase 3).
 *
 * Consumes SQS batch events and drives the job state machine:
 * QUEUED -> RUNNING -> COMPLETED, with RUNNING -> RETRYING on failure.
 * Retries are SQS redeliveries; when the receive count reaches the max, the
 * job is marked DEAD_LETTER and the message is failed so SQS moves it to the
 * dead-letter queue.
 *
 * The review pipeline itself (context, analyzers, AI, publishing) arrives in
 * Phases 4–8 via the `reviewJob` dependency.
 */

const SqsRecordSchema = z.object({
  messageId: z.string(),
  body: z.string(),
  attributes: z
    .object({
      ApproximateReceiveCount: z.string().optional(),
    })
    .optional(),
});

const SqsEventSchema = z.object({
  Records: z.array(SqsRecordSchema).min(1),
});

export interface ReviewJobRequest {
  jobId: string;
  pullRequestNumber: number;
  headSha: string;
}

export interface WorkerOptions {
  jobStore: JobStore;
  /**
   * Runs the actual review for a job. Injected by the pipeline phases;
   * defaults to a no-op so the transport layer is exercisable end-to-end.
   */
  reviewJob?: (job: ReviewJobRequest) => Promise<void>;
  /** Receive count at which a job is marked DEAD_LETTER. Must match the SQS redrive policy. */
  maxReceiveCount?: number;
}

export interface BatchResult {
  /** SQS partial batch response: messageIds that must be retried. */
  batchItemFailures: { itemIdentifier: string }[];
}

export async function handleQueueEvent(
  event: unknown,
  log: Logger,
  options: WorkerOptions,
): Promise<BatchResult> {
  const parsedEvent = SqsEventSchema.safeParse(event);
  if (!parsedEvent.success) {
    log.error({ issues: parsedEvent.error.issues.length }, 'discarded malformed queue event');
    // A malformed event cannot be mapped to message ids; SQS will redeliver
    // and eventually route it to the dead-letter queue.
    return { batchItemFailures: [] };
  }

  const maxReceiveCount = options.maxReceiveCount ?? 5;
  const batchItemFailures: { itemIdentifier: string }[] = [];

  for (const record of parsedEvent.data.Records) {
    const receiveCount = Number(record.attributes?.ApproximateReceiveCount ?? '1');
    try {
      const jobMessage = parseJobMessage(JSON.parse(record.body));
      await processJob(jobMessage, receiveCount, maxReceiveCount, options, log);
    } catch (error) {
      log.error(
        { messageId: record.messageId, receiveCount, error: (error as Error).message },
        'job processing failed; will retry',
      );
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }

  return { batchItemFailures };
}

async function processJob(
  message: { jobId: string; pullRequestNumber: number; headSha: string },
  receiveCount: number,
  maxReceiveCount: number,
  options: WorkerOptions,
  log: Logger,
): Promise<void> {
  const now = (): string => new Date().toISOString();
  const job = await options.jobStore.getJob(message.jobId);
  if (job === null) {
    // The job record is the source of truth; a missing record means the
    // message predates persistence or the store lost it. Nothing to run.
    log.warn({ jobId: message.jobId }, 'job record not found; discarding message');
    return;
  }

  // RETRYING covers redeliveries: SQS is the retry mechanism, so a job in
  // RETRYING goes straight back to RUNNING.
  if (job.state === 'RETRYING') {
    await options.jobStore.transitionState(message.jobId, 'RETRYING', 'RUNNING', now(), {
      attemptCount: receiveCount,
      startedAt: now(),
    });
  } else {
    await options.jobStore.transitionState(message.jobId, 'QUEUED', 'RUNNING', now(), {
      attemptCount: receiveCount,
      startedAt: now(),
    });
  }

  try {
    if (options.reviewJob) {
      await options.reviewJob({
        jobId: message.jobId,
        pullRequestNumber: message.pullRequestNumber,
        headSha: message.headSha,
      });
    }

    await options.jobStore.transitionState(message.jobId, 'RUNNING', 'COMPLETED', now(), {
      completedAt: now(),
    });
    log.info({ jobId: message.jobId, headSha: message.headSha }, 'review job completed');
  } catch (error) {
    const errorCode = (error as Error).message.slice(0, 200);
    if (receiveCount >= maxReceiveCount) {
      await options.jobStore.transitionState(message.jobId, 'RUNNING', 'DEAD_LETTER', now(), {
        errorCode,
      });
      log.error({ jobId: message.jobId, receiveCount }, 'job marked DEAD_LETTER');
    } else {
      await options.jobStore.transitionState(message.jobId, 'RUNNING', 'RETRYING', now(), {
        errorCode,
        attemptCount: receiveCount,
      });
    }
    // Re-throw so SQS retries the message (or moves it to the DLQ).
    throw error;
  }
}
