import { describe, expect, it, vi } from 'vitest';
import {
  parseFeedbackCliArgs,
  runRecordFindingFeedbackCli,
} from '../../../scripts/record-finding-feedback.js';

describe('record-finding-feedback CLI', () => {
  it('parses valid CLI arguments and rejects invalid labels', () => {
    const parsed = parseFeedbackCliArgs(
      [
        '--review-id',
        'review#10#20#1#sha#1.0.0',
        '--finding-id',
        'finding-abc',
        '--label',
        'false_positive',
        '--recorded-by',
        'maintainer-1',
        '--note',
        'Sanitized upstream',
      ],
      { TABLE_NAME: 'ReviewJobsTable' },
    );

    expect(parsed).toEqual({
      tableName: 'ReviewJobsTable',
      reviewId: 'review#10#20#1#sha#1.0.0',
      findingId: 'finding-abc',
      label: 'false_positive',
      recordedBy: 'maintainer-1',
      note: 'Sanitized upstream',
    });

    expect(() =>
      parseFeedbackCliArgs([
        '--review-id',
        'r1',
        '--finding-id',
        'f1',
        '--label',
        'invalid_label',
        '--recorded-by',
        'op',
      ]),
    ).toThrow(/Invalid --label/i);
  });

  it('records feedback via store and emits FindingFeedback EMF metric', async () => {
    const recordFindingFeedback = vi.fn().mockResolvedValue(undefined);
    const increment = vi.fn();

    const result = await runRecordFindingFeedbackCli(
      {
        tableName: 'ReviewJobsTable',
        reviewId: 'review#10#20#1#sha#1.0.0',
        findingId: 'finding-abc',
        label: 'valid',
        recordedBy: 'maintainer-1',
      },
      {
        store: { recordFindingFeedback },
        metrics: { emit: vi.fn(), increment },
        now: () => new Date('2027-01-02T00:00:00.000Z'),
      },
    );

    expect(recordFindingFeedback).toHaveBeenCalledWith({
      reviewId: 'review#10#20#1#sha#1.0.0',
      findingId: 'finding-abc',
      label: 'valid',
      recordedBy: 'maintainer-1',
      recordedAt: '2027-01-02T00:00:00.000Z',
    });
    expect(increment).toHaveBeenCalledWith('FindingFeedback', 1, { label: 'valid' });
    expect(result.recorded).toBe(true);
  });
});
