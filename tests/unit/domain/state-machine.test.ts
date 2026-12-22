import { describe, expect, it } from 'vitest';
import {
  ALLOWED_JOB_TRANSITIONS,
  NON_TERMINAL_CANCELLABLE_STATES,
  OPERATOR_REPLAYABLE_STATES,
  TERMINAL_JOB_STATES,
  assertValidJobTransition,
  canOperatorReplayState,
  canTransitionJobState,
  isCancellableOnUninstall,
  isTerminalJobState,
} from '../../../src/domain/review/state-machine.js';
import type { ReviewJobState } from '../../../src/domain/review/types.js';

describe('ReviewJob state machine', () => {
  it('identifies terminal and non-terminal states accurately', () => {
    const expectedTerminal: ReviewJobState[] = [
      'COMPLETED',
      'COMPLETED_NO_FINDINGS',
      'PARTIAL',
      'SUPERSEDED',
      'IGNORED',
      'DUPLICATE',
      'SKIPPED',
      'FAILED_PERMANENT',
      'CANCELLED',
    ];

    const expectedActive: ReviewJobState[] = [
      'RECEIVED',
      'QUEUED',
      'FETCHING_CONTEXT',
      'ANALYZING',
      'VALIDATING',
      'PUBLISHING',
      'FAILED_RETRYABLE',
    ];

    for (const state of expectedTerminal) {
      expect(isTerminalJobState(state)).toBe(true);
      expect(TERMINAL_JOB_STATES.has(state)).toBe(true);
      expect(ALLOWED_JOB_TRANSITIONS[state]).toEqual([]);
    }

    for (const state of expectedActive) {
      expect(isTerminalJobState(state)).toBe(false);
      expect(TERMINAL_JOB_STATES.has(state)).toBe(false);
    }
  });

  it('allows legal lifecycle, retry, superseding, and cancellation transitions', () => {
    expect(canTransitionJobState('RECEIVED', 'QUEUED')).toBe(true);
    expect(canTransitionJobState('QUEUED', 'FETCHING_CONTEXT')).toBe(true);
    expect(canTransitionJobState('QUEUED', 'CANCELLED')).toBe(true);
    expect(canTransitionJobState('QUEUED', 'SUPERSEDED')).toBe(true);
    expect(canTransitionJobState('FETCHING_CONTEXT', 'ANALYZING')).toBe(true);
    expect(canTransitionJobState('FETCHING_CONTEXT', 'SKIPPED')).toBe(true);
    expect(canTransitionJobState('FETCHING_CONTEXT', 'SUPERSEDED')).toBe(true);
    expect(canTransitionJobState('ANALYZING', 'VALIDATING')).toBe(true);
    expect(canTransitionJobState('ANALYZING', 'PARTIAL')).toBe(true);
    expect(canTransitionJobState('VALIDATING', 'PUBLISHING')).toBe(true);
    expect(canTransitionJobState('VALIDATING', 'COMPLETED_NO_FINDINGS')).toBe(true);
    expect(canTransitionJobState('VALIDATING', 'SUPERSEDED')).toBe(true);
    expect(canTransitionJobState('PUBLISHING', 'COMPLETED')).toBe(true);
    expect(canTransitionJobState('PUBLISHING', 'PARTIAL')).toBe(true);
    expect(canTransitionJobState('FAILED_RETRYABLE', 'QUEUED')).toBe(true);
    expect(canTransitionJobState('FAILED_RETRYABLE', 'FETCHING_CONTEXT')).toBe(true);
    expect(canTransitionJobState('FAILED_RETRYABLE', 'FAILED_PERMANENT')).toBe(true);
  });

  it('rejects illegal or backward transitions', () => {
    const illegalPairs: Array<[ReviewJobState, ReviewJobState]> = [
      ['COMPLETED', 'QUEUED'],
      ['COMPLETED', 'PUBLISHING'],
      ['SUPERSEDED', 'ANALYZING'],
      ['CANCELLED', 'QUEUED'],
      ['PUBLISHING', 'FETCHING_CONTEXT'],
      ['FETCHING_CONTEXT', 'PUBLISHING'],
      ['ANALYZING', 'QUEUED'],
    ];

    for (const [from, to] of illegalPairs) {
      expect(canTransitionJobState(from, to)).toBe(false);
      expect(() => {
        assertValidJobTransition(from, to);
      }).toThrow(/illegal.*transition/i);
    }
  });

  it('allows idempotent publication reconciliation transitions and active-state replay', () => {
    expect(canTransitionJobState('RECEIVED', 'CANCELLED')).toBe(true);
    expect(canTransitionJobState('QUEUED', 'COMPLETED')).toBe(true);
    expect(canTransitionJobState('QUEUED', 'PARTIAL')).toBe(true);
    expect(canTransitionJobState('FETCHING_CONTEXT', 'COMPLETED')).toBe(true);
    expect(canTransitionJobState('ANALYZING', 'COMPLETED')).toBe(true);
    expect(canTransitionJobState('VALIDATING', 'COMPLETED')).toBe(true);

    const replayable: ReviewJobState[] = [
      'QUEUED',
      'FETCHING_CONTEXT',
      'ANALYZING',
      'VALIDATING',
      'PUBLISHING',
      'FAILED_RETRYABLE',
      'FAILED_PERMANENT',
      'PARTIAL',
    ];
    for (const state of replayable) {
      expect(OPERATOR_REPLAYABLE_STATES.has(state)).toBe(true);
      expect(canOperatorReplayState(state)).toBe(true);
    }

    const nonReplayable: ReviewJobState[] = [
      'COMPLETED',
      'COMPLETED_NO_FINDINGS',
      'CANCELLED',
      'SUPERSEDED',
      'SKIPPED',
      'IGNORED',
      'DUPLICATE',
      'FETCHING_CONTEXT',
      'ANALYZING',
    ];
    for (const state of nonReplayable) {
      expect(canOperatorReplayState(state)).toBe(false);
    }

    const cancellable: ReviewJobState[] = [
      'RECEIVED',
      'QUEUED',
      'FETCHING_CONTEXT',
      'ANALYZING',
      'VALIDATING',
      'PUBLISHING',
      'FAILED_RETRYABLE',
    ];
    for (const state of cancellable) {
      expect(NON_TERMINAL_CANCELLABLE_STATES.has(state)).toBe(true);
      expect(isCancellableOnUninstall(state)).toBe(true);
    }
    expect(isCancellableOnUninstall('COMPLETED')).toBe(false);
    expect(isCancellableOnUninstall('CANCELLED')).toBe(false);
    expect(isCancellableOnUninstall('FAILED_PERMANENT')).toBe(false);
  });
});
