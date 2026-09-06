import { describe, expect, it } from 'vitest';
import { parseModelOutput } from './review-engine.js';

describe('parseModelOutput', () => {
  it('parses a bare JSON array', () => {
    const result = parseModelOutput(
      '[{"ruleId":"AI-1","category":"security","severity":"high","confidence":0.9,"file":"src/a.ts","startLine":1,"endLine":2,"title":"Test","explanation":"Evidence shows the issue.","evidence":"line 1","recommendation":"Fix it."}]',
    );
    expect(result).toHaveLength(1);
    expect(result[0]?.ruleId).toBe('AI-1');
  });

  it('parses JSON wrapped in code fences', () => {
    const result = parseModelOutput('```json\n[{"ruleId":"AI-1"}]\n```');
    expect(result).toHaveLength(1);
    expect(result[0]?.ruleId).toBe('AI-1');
  });

  it('parses JSON wrapped in fenced blocks without language tag', () => {
    const result = parseModelOutput('```\n[]\n```');
    expect(result).toHaveLength(0);
  });

  it('returns empty array for empty content', () => {
    expect(parseModelOutput('')).toEqual([]);
    expect(parseModelOutput('   ')).toEqual([]);
  });

  it('returns empty array for literal empty JSON array', () => {
    expect(parseModelOutput('[]')).toEqual([]);
  });

  it('throws on non-array JSON', () => {
    expect(() => parseModelOutput('{"not": "an array"}')).toThrow('not a JSON array');
  });

  it('throws on invalid JSON', () => {
    expect(() => parseModelOutput('{invalid')).toThrow();
  });

  it('strips prose around the JSON array', () => {
    const result = parseModelOutput('Here are my findings:\n```json\n[{"ruleId":"AI-1"}]\n```');
    expect(result).toHaveLength(1);
  });
});
