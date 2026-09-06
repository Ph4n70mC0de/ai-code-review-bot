import type { JobState } from './job-state.js';

/** Persisted review job. Field names follow the plan's data model (§9). */
export interface JobRecord {
  jobId: string;
  /** installation:repository:pull_request:head_sha — the idempotency key. */
  jobKey: string;
  installationId: number;
  repositoryId: number;
  repositoryFullName: string;
  pullRequestNumber: number;
  headSha: string;
  state: JobState;
  attemptCount: number;
  createdAt: string;
  updatedAt: string;
  startedAt?: string;
  completedAt?: string;
  errorCode?: string;
  lastDeliveryId?: string;
}

/** Attributes of a new job, before it has state or timestamps. */
export interface NewJob {
  jobId: string;
  jobKey: string;
  installationId: number;
  repositoryId: number;
  repositoryFullName: string;
  pullRequestNumber: number;
  headSha: string;
  lastDeliveryId?: string;
}

export interface StatePatch {
  errorCode?: string;
  attemptCount?: number;
  completedAt?: string;
  startedAt?: string;
}
