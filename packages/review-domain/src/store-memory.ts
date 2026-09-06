import type { JobRecord, NewJob, StatePatch } from './job-record.js';
import { assertTransition, type JobState } from './job-state.js';
import type { JobStore } from './job-store.js';
import { StateConflictError } from './job-store.js';

/**
 * In-memory JobStore. Single-instance only — used for unit tests and local
 * development without AWS. Production uses the DynamoDB store, which enforces
 * the same transitions atomically.
 */
export class InMemoryJobStore implements JobStore {
  private readonly jobsById = new Map<string, JobRecord>();
  private readonly idsByKey = new Map<string, string>();

  async getJobByKey(jobKey: string): Promise<JobRecord | null> {
    const id = this.idsByKey.get(jobKey);
    return id !== undefined ? (this.jobsById.get(id) ?? null) : null;
  }

  async getJob(jobId: string): Promise<JobRecord | null> {
    const job = this.jobsById.get(jobId);
    return job ? { ...job } : null;
  }

  async createJobIfAbsent(job: NewJob, now: string): Promise<{ job: JobRecord; created: boolean }> {
    const existingId = this.idsByKey.get(job.jobKey);
    if (existingId !== undefined) {
      const existing = this.jobsById.get(existingId);
      if (existing) {
        return { job: { ...existing }, created: false };
      }
    }

    const record: JobRecord = {
      ...job,
      state: 'RECEIVED',
      attemptCount: 0,
      createdAt: now,
      updatedAt: now,
    };
    this.jobsById.set(record.jobId, record);
    this.idsByKey.set(record.jobKey, record.jobId);
    return { job: { ...record }, created: true };
  }

  async transitionState(
    jobId: string,
    expectedState: JobState,
    to: JobState,
    now: string,
    patch?: StatePatch,
  ): Promise<JobRecord> {
    const job = this.jobsById.get(jobId);
    if (!job) {
      throw new StateConflictError(jobId, expectedState);
    }
    if (job.state !== expectedState) {
      throw new StateConflictError(jobId, expectedState);
    }
    assertTransition(expectedState, to);

    const updated: JobRecord = {
      ...job,
      ...patch,
      state: to,
      updatedAt: now,
    };
    this.jobsById.set(jobId, updated);
    return { ...updated };
  }
}
