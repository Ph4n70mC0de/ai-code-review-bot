import type { ReviewJobState } from './types.js';

export const TERMINAL_JOB_STATES: ReadonlySet<ReviewJobState> = new Set<ReviewJobState>([
  'COMPLETED',
  'COMPLETED_NO_FINDINGS',
  'PARTIAL',
  'SUPERSEDED',
  'IGNORED',
  'DUPLICATE',
  'SKIPPED',
  'FAILED_PERMANENT',
  'CANCELLED',
]);

/**
 * Centralized ReviewJob state transitions matching Section 5.4 of the implementation plan,
 * including direct stale-SHA superseding, installation cancellation, and retry re-entry.
 */
export const ALLOWED_JOB_TRANSITIONS: Readonly<Record<ReviewJobState, readonly ReviewJobState[]>> =
  {
    RECEIVED: ['QUEUED', 'IGNORED', 'DUPLICATE', 'CANCELLED'],
    QUEUED: [
      'FETCHING_CONTEXT',
      'FAILED_RETRYABLE',
      'CANCELLED',
      'SUPERSEDED',
      'COMPLETED',
      'COMPLETED_NO_FINDINGS',
      'PARTIAL',
    ],
    FETCHING_CONTEXT: [
      'ANALYZING',
      'SKIPPED',
      'FAILED_RETRYABLE',
      'FAILED_PERMANENT',
      'COMPLETED',
      'COMPLETED_NO_FINDINGS',
      'PARTIAL',
      'CANCELLED',
      'SUPERSEDED',
    ],
    ANALYZING: [
      'VALIDATING',
      'FAILED_RETRYABLE',
      'FAILED_PERMANENT',
      'COMPLETED',
      'COMPLETED_NO_FINDINGS',
      'PARTIAL',
      'CANCELLED',
      'SUPERSEDED',
    ],
    VALIDATING: [
      'PUBLISHING',
      'COMPLETED',
      'COMPLETED_NO_FINDINGS',
      'FAILED_RETRYABLE',
      'FAILED_PERMANENT',
      'PARTIAL',
      'CANCELLED',
      'SUPERSEDED',
    ],
    PUBLISHING: [
      'COMPLETED',
      'COMPLETED_NO_FINDINGS',
      'PARTIAL',
      'FAILED_RETRYABLE',
      'FAILED_PERMANENT',
      'CANCELLED',
      'SUPERSEDED',
    ],
    FAILED_RETRYABLE: [
      'QUEUED',
      'FETCHING_CONTEXT',
      'COMPLETED',
      'COMPLETED_NO_FINDINGS',
      'PARTIAL',
      'FAILED_PERMANENT',
      'CANCELLED',
      'SUPERSEDED',
    ],
    COMPLETED: [],
    COMPLETED_NO_FINDINGS: [],
    PARTIAL: [],
    SUPERSEDED: [],
    IGNORED: [],
    DUPLICATE: [],
    SKIPPED: [],
    FAILED_PERMANENT: [],
    CANCELLED: [],
  };

/**
 * Returns true if the job state is terminal and no further automatic transitions are permitted.
 */
export function isTerminalJobState(state: ReviewJobState): boolean {
  return TERMINAL_JOB_STATES.has(state);
}

/**
 * Returns true if transitioning from `from` to `to` is permitted by the state machine.
 */
export function canTransitionJobState(from: ReviewJobState, to: ReviewJobState): boolean {
  return ALLOWED_JOB_TRANSITIONS[from].includes(to);
}

/**
 * Throws an error if the transition from `from` to `to` is illegal.
 */
export function assertValidJobTransition(from: ReviewJobState, to: ReviewJobState): void {
  if (!canTransitionJobState(from, to)) {
    throw new Error(`Illegal ReviewJob state transition: ${from} -> ${to}`);
  }
}

/**
 * Job states eligible for explicit operator-initiated DLQ replay back to `QUEUED`.
 */
export const OPERATOR_REPLAYABLE_STATES: ReadonlySet<ReviewJobState> = new Set<ReviewJobState>([
  'QUEUED',
  'FETCHING_CONTEXT',
  'ANALYZING',
  'VALIDATING',
  'PUBLISHING',
  'FAILED_RETRYABLE',
  'FAILED_PERMANENT',
  'PARTIAL',
]);

/**
 * Returns true if an operator replay is permitted from the given job state.
 */
export function canOperatorReplayState(state: ReviewJobState): boolean {
  return OPERATOR_REPLAYABLE_STATES.has(state);
}

/**
 * Active in-flight processing states eligible for stale-lease reclamation
 * if a worker Lambda times out or crashes mid-execution.
 */
export const ACTIVE_PROCESSING_STATES: ReadonlySet<ReviewJobState> = new Set<ReviewJobState>([
  'FETCHING_CONTEXT',
  'ANALYZING',
  'VALIDATING',
  'PUBLISHING',
]);

/**
 * Non-terminal states that should be cancelled when a GitHub App installation is deleted.
 */
export const NON_TERMINAL_CANCELLABLE_STATES: ReadonlySet<ReviewJobState> = new Set<ReviewJobState>(
  [
    'RECEIVED',
    'QUEUED',
    'FETCHING_CONTEXT',
    'ANALYZING',
    'VALIDATING',
    'PUBLISHING',
    'FAILED_RETRYABLE',
  ],
);

/**
 * Returns true if a job in `state` is non-terminal and should be cancelled on App uninstallation.
 */
export function isCancellableOnUninstall(state: ReviewJobState): boolean {
  return NON_TERMINAL_CANCELLABLE_STATES.has(state);
}
