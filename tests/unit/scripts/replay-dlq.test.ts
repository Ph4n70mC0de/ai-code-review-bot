import { describe, expect, it } from 'vitest';
import { parseReplayCliArgs } from '../../../scripts/replay-dlq.js';

describe('parseReplayCliArgs', () => {
  it('defaults to inspect mode with dryRun=true and safe bounds', () => {
    const parsed = parseReplayCliArgs([], {
      REVIEW_DLQ_URL: 'https://sqs.us-east-1.amazonaws.com/123/dlq',
      REVIEW_QUEUE_URL: 'https://sqs.us-east-1.amazonaws.com/123/queue',
      TABLE_NAME: 'ReviewJobs',
    });

    expect(parsed.mode).toBe('inspect');
    expect(parsed.dryRun).toBe(true);
    expect(parsed.confirmed).toBe(false);
    expect(parsed.maxMessages).toBe(10);
    expect(parsed.dlqUrl).toBe('https://sqs.us-east-1.amazonaws.com/123/dlq');
    expect(parsed.queueUrl).toBe('https://sqs.us-east-1.amazonaws.com/123/queue');
    expect(parsed.tableName).toBe('ReviewJobs');
  });

  it('requires explicit --confirm and absence of --dry-run to set dryRun=false', () => {
    const dryForced = parseReplayCliArgs([
      '--mode',
      'replay',
      '--confirm',
      '--dry-run',
      '--replayed-by',
      'alice',
      '--reason',
      'fixed outage',
    ]);
    expect(dryForced.dryRun).toBe(true);
    expect(dryForced.confirmed).toBe(true);

    const live = parseReplayCliArgs([
      '--mode',
      'replay',
      '--confirm',
      '--max-messages',
      '25',
      '--installation-id',
      '101',
      '--review-id',
      'review#101#202#42#aaaa#1.0.0',
      '--replayed-by',
      'alice',
      '--reason',
      'fixed outage',
      '--purge-ineligible',
    ]);
    expect(live.mode).toBe('replay');
    expect(live.dryRun).toBe(false);
    expect(live.confirmed).toBe(true);
    expect(live.maxMessages).toBe(25);
    expect(live.installationIdFilter).toBe(101);
    expect(live.reviewIdFilter).toBe('review#101#202#42#aaaa#1.0.0');
    expect(live.replayedBy).toBe('alice');
    expect(live.reason).toBe('fixed outage');
    expect(live.purgeIneligible).toBe(true);
  });
});
