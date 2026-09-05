import { describe, expect, it } from 'vitest';
import { isAtLeast, severityRank } from './severity.js';

describe('severityRank', () => {
  it('orders severities from info to critical', () => {
    expect(severityRank('info')).toBeLessThan(severityRank('low'));
    expect(severityRank('low')).toBeLessThan(severityRank('medium'));
    expect(severityRank('medium')).toBeLessThan(severityRank('high'));
    expect(severityRank('high')).toBeLessThan(severityRank('critical'));
  });
});

describe('isAtLeast', () => {
  it('matches at the threshold', () => {
    expect(isAtLeast('medium', 'medium')).toBe(true);
  });

  it('rejects below the threshold', () => {
    expect(isAtLeast('low', 'medium')).toBe(false);
  });

  it('passes above the threshold', () => {
    expect(isAtLeast('critical', 'high')).toBe(true);
  });
});
