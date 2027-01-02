import { z } from 'zod';
import type { FileFilterPolicy } from './file-filter.js';
import type { PrContextBudgetPolicy } from '../../application/review-orchestrator/pr-context.service.js';
import type { PublicationPolicyConfig } from './publication-policy.js';

export const REPO_CONFIG_FILE_PATH = '.ai-code-review.json';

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
 * Merges operator-managed DynamoDB configuration with an optional base-branch `.ai-code-review.json`.
 * Security-sensitive invariant: repo files can only narrow scope/caps, never weaken operator opt-outs
 * or raise limits above operator ceilings.
 */
export function mergeRepositoryConfigs(
  operatorConfig: RepositoryConfig | null | undefined,
  repoFileConfig: RepositoryConfig | null | undefined,
): RepositoryConfig | null {
  if (!operatorConfig && !repoFileConfig) {
    return null;
  }
  if (!operatorConfig) {
    return repoFileConfig ?? null;
  }
  if (!repoFileConfig) {
    return operatorConfig;
  }

  const enabled =
    operatorConfig.enabled === false || repoFileConfig.enabled === false
      ? false
      : operatorConfig.enabled === true || repoFileConfig.enabled === true
        ? true
        : undefined;

  const excludedPrefixes =
    operatorConfig.excludedPathPrefixes || repoFileConfig.excludedPathPrefixes
      ? Array.from(
          new Set([
            ...(operatorConfig.excludedPathPrefixes ?? []),
            ...(repoFileConfig.excludedPathPrefixes ?? []),
          ]),
        ).slice(0, 100)
      : undefined;

  const minOpt = (a: number | undefined, b: number | undefined): number | undefined => {
    if (a !== undefined && b !== undefined) {
      return Math.min(a, b);
    }
    return a ?? b;
  };

  const enabledCategories =
    operatorConfig.enabledCategories && repoFileConfig.enabledCategories
      ? operatorConfig.enabledCategories.filter((c) =>
          repoFileConfig.enabledCategories?.includes(c),
        )
      : (operatorConfig.enabledCategories ?? repoFileConfig.enabledCategories);

  const reviewProfile = operatorConfig.reviewProfile ?? repoFileConfig.reviewProfile;
  const allowLowSeverityInline =
    operatorConfig.allowLowSeverityInline ?? repoFileConfig.allowLowSeverityInline;
  const failOnSeverity = operatorConfig.failOnSeverity ?? repoFileConfig.failOnSeverity;
  const maxFiles = minOpt(operatorConfig.maxFiles, repoFileConfig.maxFiles);
  const maxTotalChangedLines = minOpt(
    operatorConfig.maxTotalChangedLines,
    repoFileConfig.maxTotalChangedLines,
  );
  const maxContextTokens = minOpt(operatorConfig.maxContextTokens, repoFileConfig.maxContextTokens);
  const maxInlineComments = minOpt(
    operatorConfig.maxInlineComments,
    repoFileConfig.maxInlineComments,
  );

  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(reviewProfile !== undefined ? { reviewProfile } : {}),
    ...(enabledCategories !== undefined ? { enabledCategories } : {}),
    ...(excludedPrefixes !== undefined ? { excludedPathPrefixes: excludedPrefixes } : {}),
    ...(maxFiles !== undefined ? { maxFiles } : {}),
    ...(maxTotalChangedLines !== undefined ? { maxTotalChangedLines } : {}),
    ...(maxContextTokens !== undefined ? { maxContextTokens } : {}),
    ...(maxInlineComments !== undefined ? { maxInlineComments } : {}),
    ...(allowLowSeverityInline !== undefined ? { allowLowSeverityInline } : {}),
    ...(failOnSeverity !== undefined ? { failOnSeverity } : {}),
  };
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
