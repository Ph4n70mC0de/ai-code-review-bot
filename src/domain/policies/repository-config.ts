import { z } from 'zod';
import type { FileFilterPolicy } from './file-filter.js';
import type { PrContextBudgetPolicy } from '../../application/review-orchestrator/pr-context.service.js';
import type { PublicationPolicyConfig } from './publication-policy.js';

export const RepositoryConfigSchema = z.object({
  enabled: z.boolean().optional(),
  reviewProfile: z.enum(['balanced', 'strict', 'security_only']).optional(),
  enabledCategories: z
    .array(
      z.enum([
        'correctness',
        'security',
        'performance',
        'reliability',
        'maintainability',
        'testing',
        'api_design',
      ]),
    )
    .optional(),
  excludedPathPrefixes: z.array(z.string().min(1)).max(100).optional(),
  maxFiles: z.number().int().min(1).max(100).optional(),
  maxTotalChangedLines: z.number().int().min(50).max(50_000).optional(),
  maxContextTokens: z.number().int().min(1_000).max(120_000).optional(),
  maxInlineComments: z.number().int().min(0).max(50).optional(),
  allowLowSeverityInline: z.boolean().optional(),
  failOnSeverity: z.enum(['none', 'critical', 'high']).optional(),
});

export type RepositoryConfig = z.infer<typeof RepositoryConfigSchema>;

export interface RepositoryConfigProvider {
  getRepositoryConfig(
    installationId: number,
    repositoryId: number,
  ): Promise<RepositoryConfig | null>;
}

/**
 * Extracts optional FileFilterPolicy overrides from a validated RepositoryConfig.
 */
export function toFileFilterOverrides(
  config: RepositoryConfig | null | undefined,
): Partial<FileFilterPolicy> | undefined {
  if (!config?.excludedPathPrefixes) {
    return undefined;
  }
  return { excludedPathPrefixes: config.excludedPathPrefixes };
}

/**
 * Extracts optional PrContextBudgetPolicy overrides from a validated RepositoryConfig.
 */
export function toBudgetOverrides(
  config: RepositoryConfig | null | undefined,
): Partial<PrContextBudgetPolicy> | undefined {
  if (!config) {
    return undefined;
  }
  const overrides: Partial<Record<keyof PrContextBudgetPolicy, number>> = {};
  if (config.maxFiles !== undefined) {
    overrides.maxFiles = config.maxFiles;
  }
  if (config.maxTotalChangedLines !== undefined) {
    overrides.maxTotalChangedLines = config.maxTotalChangedLines;
  }
  if (config.maxContextTokens !== undefined) {
    overrides.maxContextTokens = config.maxContextTokens;
  }
  return Object.keys(overrides).length > 0 ? overrides : undefined;
}

/**
 * Extracts optional PublicationPolicyConfig overrides from a validated RepositoryConfig.
 */
export function toPublicationPolicy(
  config: RepositoryConfig | null | undefined,
): PublicationPolicyConfig | undefined {
  if (!config) {
    return undefined;
  }
  return {
    ...(config.reviewProfile !== undefined ? { reviewProfile: config.reviewProfile } : {}),
    ...(config.enabledCategories !== undefined
      ? { enabledCategories: config.enabledCategories }
      : {}),
    ...(config.maxInlineComments !== undefined
      ? { maxInlineComments: config.maxInlineComments }
      : {}),
    ...(config.allowLowSeverityInline !== undefined
      ? { allowLowSeverityInline: config.allowLowSeverityInline }
      : {}),
    ...(config.failOnSeverity !== undefined ? { failOnSeverity: config.failOnSeverity } : {}),
  };
}
