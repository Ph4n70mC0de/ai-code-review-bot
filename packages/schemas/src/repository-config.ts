import { z } from 'zod';
import { SeveritySchema } from './severity.js';

const IGNORE_PATH_MAX = 64;

/**
 * Optional per-repository configuration file (`.ai-review.yml` in the target
 * repository). Parsing is strict: unknown keys are rejected rather than
 * silently accepted, so a typo cannot disable a control the repository
 * believed it had configured.
 */
const ChecksSchema = z.object({
  security: z.boolean().default(true),
  correctness: z.boolean().default(true),
  performance: z.boolean().default(true),
  maintainability: z.boolean().default(true),
  tests: z.boolean().default(true),
});

const IgnorePathSchema = z
  .string()
  .min(1)
  .max(256)
  .refine((p) => !p.startsWith('/') && !p.includes('\\'), 'ignore paths must be repo-relative')
  .refine((p) => !p.split(/[/\\]/).includes('..'), 'ignore paths must not traverse upward');

const ReviewSchema = z.object({
  enabled: z.boolean().default(true),
  severity_threshold: SeveritySchema.default('medium'),
  confidence_threshold: z.number().min(0).max(1).default(0.7),
  max_comments: z.number().int().min(1).max(50).default(12),
  run_on_draft: z.boolean().default(false),
  review_mode: z.enum(['full', 'delta', 'changed-only']).default('full'),
});

const ResourcesSchema = z.object({
  enabled: z.boolean().default(true),
  max_per_review: z.number().int().min(1).max(10).default(3),
});

export const RepositoryConfigSchema = z
  .object({
    review: ReviewSchema.default({}),
    paths: z
      .object({
        ignore: z.array(IgnorePathSchema).max(IGNORE_PATH_MAX).default([]),
      })
      .default({}),
    checks: ChecksSchema.default({}),
    resources: ResourcesSchema.default({}),
  })
  .strict();

export type RepositoryConfig = z.infer<typeof RepositoryConfigSchema>;

/** The configuration a repository gets when it ships no config file. */
export function defaultRepositoryConfig(): RepositoryConfig {
  return RepositoryConfigSchema.parse({});
}
