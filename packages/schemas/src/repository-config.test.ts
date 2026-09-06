import { describe, expect, it } from 'vitest';
import { defaultRepositoryConfig, RepositoryConfigSchema } from './repository-config.js';
import { parseRepositoryConfig } from './parse-repository-config.js';

describe('RepositoryConfigSchema', () => {
  it('applies documented defaults to an empty object', () => {
    const config = RepositoryConfigSchema.parse({});
    expect(config.review).toEqual({
      enabled: true,
      severity_threshold: 'medium',
      confidence_threshold: 0.7,
      max_comments: 12,
      run_on_draft: false,
      review_mode: 'full',
    });
    expect(config.checks.security).toBe(true);
    expect(config.resources.max_per_review).toBe(3);
  });

  it('rejects unknown keys instead of silently accepting them', () => {
    const result = RepositoryConfigSchema.safeParse({
      review: { severity_threshold: 'high' },
      autodeploy: true,
    });
    expect(result.success).toBe(false);
  });

  it('rejects out-of-range max_comments', () => {
    const result = RepositoryConfigSchema.safeParse({ review: { max_comments: 500 } });
    expect(result.success).toBe(false);
  });

  it('rejects traversal in ignore paths', () => {
    const result = RepositoryConfigSchema.safeParse({ paths: { ignore: ['../other-repo/**'] } });
    expect(result.success).toBe(false);
  });
});

describe('defaultRepositoryConfig', () => {
  it('is stable and complete', () => {
    const config = defaultRepositoryConfig();
    expect(config.review.enabled).toBe(true);
    expect(config.paths.ignore).toEqual([]);
  });
});

describe('parseRepositoryConfig', () => {
  it('returns null for empty content', () => {
    expect(parseRepositoryConfig(null)).toBeNull();
    expect(parseRepositoryConfig('')).toBeNull();
    expect(parseRepositoryConfig('   \n')).toBeNull();
  });

  it('parses a valid configuration document', () => {
    const config = parseRepositoryConfig(`
review:
  severity_threshold: high
  max_comments: 5
paths:
  ignore:
    - "docs/**"
    - "generated/**"
checks:
  performance: false
`);
    expect(config).not.toBeNull();
    expect(config?.review.severity_threshold).toBe('high');
    expect(config?.review.max_comments).toBe(5);
    expect(config?.paths.ignore).toEqual(['docs/**', 'generated/**']);
    expect(config?.checks.performance).toBe(false);
    // Untouched checks keep their defaults.
    expect(config?.checks.security).toBe(true);
  });

  it('throws on invalid YAML', () => {
    expect(() => parseRepositoryConfig('review: [unclosed')).toThrow(/Invalid YAML/);
  });

  it('throws with issue paths on schema violations', () => {
    expect(() => parseRepositoryConfig('review:\n  max_comments: 999')).toThrow(/max_comments/);
  });

  it('throws on unknown keys in the YAML document', () => {
    expect(() => parseRepositoryConfig('deploy_hooks: true')).toThrow(
      /Invalid repository configuration/,
    );
  });
});
