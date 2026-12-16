import { describe, expect, it } from 'vitest';
import { parseCleanupCliArgs } from '../../../scripts/cleanup-installation.js';

describe('parseCleanupCliArgs', () => {
  it('defaults to dryRun=true with 30-day retention', () => {
    const parsed = parseCleanupCliArgs(['--installation-id', '101'], {
      TABLE_NAME: 'ReviewJobs',
    });

    expect(parsed.installationId).toBe(101);
    expect(parsed.tableName).toBe('ReviewJobs');
    expect(parsed.retentionDays).toBe(30);
    expect(parsed.dryRun).toBe(true);
    expect(parsed.confirmed).toBe(false);
  });

  it('honors --confirm unless --dry-run overrides it', () => {
    const confirmed = parseCleanupCliArgs([
      '--installation-id',
      '101',
      '--table-name',
      'ReviewJobs',
      '--initiated-by',
      'oncall-eng',
      '--reason',
      'GDPR uninstall purge',
      '--retention-days',
      '14',
      '--confirm',
    ]);

    expect(confirmed.dryRun).toBe(false);
    expect(confirmed.confirmed).toBe(true);
    expect(confirmed.retentionDays).toBe(14);
    expect(confirmed.initiatedBy).toBe('oncall-eng');
    expect(confirmed.reason).toBe('GDPR uninstall purge');

    const dryForced = parseCleanupCliArgs(['--installation-id', '101', '--confirm', '--dry-run']);
    expect(dryForced.dryRun).toBe(true);
  });
});
