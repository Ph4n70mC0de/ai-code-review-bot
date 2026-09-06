import { describe, expect, it } from 'vitest';
import { assertTransition, canTransition, InvalidTransitionError } from './job-state.js';

describe('job state machine', () => {
  it('allows the happy path', () => {
    expect(canTransition('RECEIVED', 'QUEUED')).toBe(true);
    expect(canTransition('QUEUED', 'RUNNING')).toBe(true);
    expect(canTransition('RUNNING', 'PUBLISHING')).toBe(true);
    expect(canTransition('PUBLISHING', 'COMPLETED')).toBe(true);
  });

  it('allows direct completion and the retry path', () => {
    expect(canTransition('RUNNING', 'COMPLETED')).toBe(true);
    expect(canTransition('RUNNING', 'RETRYING')).toBe(true);
    expect(canTransition('PUBLISHING', 'RETRYING')).toBe(true);
    expect(canTransition('RETRYING', 'QUEUED')).toBe(true);
    expect(canTransition('RETRYING', 'DEAD_LETTER')).toBe(true);
  });

  it('allows resuming a redelivered retry and terminal dead-lettering', () => {
    // SQS redelivery resumes the job in place; no re-enqueue step in between.
    expect(canTransition('RETRYING', 'RUNNING')).toBe(true);
    // The worker marks a job DEAD_LETTER once the retry budget is exhausted.
    expect(canTransition('RUNNING', 'DEAD_LETTER')).toBe(true);
    expect(canTransition('PUBLISHING', 'DEAD_LETTER')).toBe(true);
  });

  it('rejects terminal and backwards transitions', () => {
    expect(canTransition('COMPLETED', 'RUNNING')).toBe(false);
    expect(canTransition('DEAD_LETTER', 'QUEUED')).toBe(false);
    expect(canTransition('RECEIVED', 'COMPLETED')).toBe(false);
    expect(canTransition('QUEUED', 'COMPLETED')).toBe(false);
  });

  it('assertTransition throws with both states on violation', () => {
    expect(() => assertTransition('COMPLETED', 'RUNNING')).toThrow(InvalidTransitionError);
    try {
      assertTransition('DEAD_LETTER', 'QUEUED');
      expect.unreachable();
    } catch (error) {
      expect((error as InvalidTransitionError).from).toBe('DEAD_LETTER');
      expect((error as InvalidTransitionError).to).toBe('QUEUED');
    }
  });
});
