import type { JobRecord, NewJob, StatePatch } from './job-record.js';
import type { JobState } from './job-state.js';

/** Thrown when a state transition's precondition fails (concurrent writer). */
export class StateConflictError extends Error {
  readonly jobId: string;
  readonly expectedState: JobState;

  constructor(jobId: string, expectedState: JobState) {
    super(`job ${jobId} is no longer in state ${expectedState}; concurrent update detected`);
    this.name = 'StateConflictError';
    this.jobId = jobId;
    this.expectedState = expectedState;
  }
}

/**
 * Durable job persistence. Implementations must make createJobIfAbsent and
 * transitionState atomic — the idempotency of the whole pipeline depends on
 * the first, and on correctness of the second under concurrent workers.
 */
export interface JobStore {
  /** Looks up a job by its idempotency key. */
  getJobByKey(jobKey: string): Promise<JobRecord | null>;

  getJob(jobId: string): Promise<JobRecord | null>;

  /**
   * Creates a job in RECEIVED state. If a job with the same key already
   * exists, returns the existing record without modifying it.
   */
  createJobIfAbsent(job: NewJob, now: string): Promise<{ job: JobRecord; created: boolean }>;

  /**
   * Atomically moves a job from `expectedState` to `to`, applying the patch.
   * Throws StateConflictError when the job is not in `expectedState`.
   */
  transitionState(
    jobId: string,
    expectedState: JobState,
    to: JobState,
    now: string,
    patch?: StatePatch,
  ): Promise<JobRecord>;
}
