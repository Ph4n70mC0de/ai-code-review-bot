import { describe, expect, it } from 'vitest';
import {
  REPO_CONFIG_FILE_PATH,
  mergeRepositoryConfigs,
} from '../../../src/domain/policies/repository-config.js';

describe('repository-config merging', () => {
  it('defines the canonical base-branch config path', () => {
    expect(REPO_CONFIG_FILE_PATH).toBe('.ai-code-review.json');
  });

  it('returns null when both configs are absent and passes through the present one otherwise', () => {
    expect(mergeRepositoryConfigs(null, null)).toBeNull();
    expect(mergeRepositoryConfigs({ reviewProfile: 'strict' }, null)).toEqual({
      reviewProfile: 'strict',
    });
    expect(mergeRepositoryConfigs(null, { maxInlineComments: 5 })).toEqual({
      maxInlineComments: 5,
    });
  });

  it('prevents repo file from weakening operator opt-out, raising numeric caps, or broadening categories', () => {
    const merged = mergeRepositoryConfigs(
      {
        enabled: true,
        reviewProfile: 'security_only',
        enabledCategories: ['security', 'reliability'],
        excludedPathPrefixes: ['docs/'],
        maxFiles: 20,
        maxTotalChangedLines: 2000,
        maxContextTokens: 16000,
        maxInlineComments: 8,
        failOnSeverity: 'high',
        allowLowSeverityInline: false,
      },
      {
        enabled: false,
        reviewProfile: 'balanced',
        enabledCategories: ['security', 'maintainability'],
        excludedPathPrefixes: ['docs/', 'generated/'],
        maxFiles: 50,
        maxTotalChangedLines: 1000,
        maxContextTokens: 32000,
        maxInlineComments: 4,
        failOnSeverity: 'none',
        allowLowSeverityInline: true,
      },
    );

    expect(merged).toEqual({
      enabled: false,
      reviewProfile: 'security_only',
      enabledCategories: ['security'],
      excludedPathPrefixes: ['docs/', 'generated/'],
      maxFiles: 20,
      maxTotalChangedLines: 1000,
      maxContextTokens: 16000,
      maxInlineComments: 4,
      failOnSeverity: 'high',
      allowLowSeverityInline: false,
    });
  });
});
