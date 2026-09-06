/**
 * Job state model from the roadmap:
 *
 *   RECEIVED -> QUEUED -> RUNNING -> PUBLISHING -> COMPLETED
 *                          RUNNING -> RETRYING -> DEAD_LETTER
 *
 * RETRYING returns to RUNNING when the message is redelivered (SQS is the
 * retry mechanism), or to QUEUED when a job is re-enqueued with backoff.
 * RUNNING/PUBLISHING -> DEAD_LETTER happens when a failure occurs after the
 * retry budget is exhausted; the worker marks it and SQS redrives the message.
 */
export const JOB_STATES = [
  'RECEIVED',
  'QUEUED',
  'RUNNING',
  'PUBLISHING',
  'COMPLETED',
  'RETRYING',
  'DEAD_LETTER',
] as const;

export type JobState = (typeof JOB_STATES)[number];

export const ALLOWED_TRANSITIONS: Readonly<Record<JobState, readonly JobState[]>> = {
  RECEIVED: ['QUEUED'],
  QUEUED: ['RUNNING'],
  RUNNING: ['PUBLISHING', 'COMPLETED', 'RETRYING', 'DEAD_LETTER'],
  PUBLISHING: ['COMPLETED', 'RETRYING', 'DEAD_LETTER'],
  COMPLETED: [],
  RETRYING: ['RUNNING', 'QUEUED', 'DEAD_LETTER'],
  DEAD_LETTER: [],
};

export class InvalidTransitionError extends Error {
  readonly from: JobState;
  readonly to: JobState;

  constructor(from: JobState, to: JobState) {
    super(`invalid job state transition: ${from} -> ${to}`);
    this.name = 'InvalidTransitionError';
    this.from = from;
    this.to = to;
  }
}

export function canTransition(from: JobState, to: JobState): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function assertTransition(from: JobState, to: JobState): void {
  if (!canTransition(from, to)) {
    throw new InvalidTransitionError(from, to);
  }
}
