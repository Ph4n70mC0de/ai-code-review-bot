import { z } from 'zod';
import { FindingCategorySchema } from './finding.schema.js';

export const ALLOWED_LEARNING_RESOURCE_HOSTS = [
  'cheatsheetseries.owasp.org',
  'owasp.org',
  'cwe.mitre.org',
  'developer.mozilla.org',
  'www.typescriptlang.org',
  'nodejs.org',
  'docs.python.org',
] as const;

const ALLOWED_HOST_SET = new Set<string>(ALLOWED_LEARNING_RESOURCE_HOSTS);

export const LearningResourceSchema = z
  .object({
    id: z
      .string()
      .min(2)
      .max(100)
      .regex(/^[a-z0-9-]+$/, 'Learning resource ID must be a lowercase slug.'),
    title: z.string().trim().min(1).max(200),
    categories: z.array(FindingCategorySchema).min(1),
    languages: z.array(z.enum(['typescript', 'javascript', 'python'])),
    cweIds: z.array(z.string().regex(/^CWE-\d+$/)).max(20),
    owaspReferences: z.array(z.string().trim().min(1).max(40)).max(20),
    whyRelevant: z.string().trim().min(1).max(400),
    url: z.url().max(500),
    lastReviewed: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    catalogueVersion: z.string().trim().min(1).max(32),
  })
  .strict()
  .superRefine((resource, ctx) => {
    let parsed: URL;
    try {
      parsed = new URL(resource.url);
    } catch {
      ctx.addIssue({
        code: 'custom',
        path: ['url'],
        message: 'Learning resource URL must be valid.',
      });
      return;
    }

    if (parsed.protocol !== 'https:') {
      ctx.addIssue({
        code: 'custom',
        path: ['url'],
        message: 'Learning resource URL must use HTTPS.',
      });
    }

    if (!ALLOWED_HOST_SET.has(parsed.hostname.toLowerCase())) {
      ctx.addIssue({
        code: 'custom',
        path: ['url'],
        message: `Learning resource host "${parsed.hostname}" is not in ALLOWED_LEARNING_RESOURCE_HOSTS.`,
      });
    }
  });

export type LearningResource = z.infer<typeof LearningResourceSchema>;

export const LearningResourceCatalogueFileSchema = z
  .object({
    catalogue_version: z.string().trim().min(1).max(32),
    last_reviewed: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    resources: z.array(LearningResourceSchema).min(1),
  })
  .strict();

export type LearningResourceCatalogueFile = z.infer<typeof LearningResourceCatalogueFileSchema>;
