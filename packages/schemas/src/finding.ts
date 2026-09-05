import { z } from 'zod';
import { SeveritySchema } from './severity.js';

export const FINDING_CATEGORIES = [
  'correctness',
  'security',
  'reliability',
  'performance',
  'maintainability',
  'testing',
  'api-compatibility',
] as const;

export const FindingCategorySchema = z.enum(FINDING_CATEGORIES);
export type FindingCategory = z.infer<typeof FindingCategorySchema>;

/**
 * A review finding, whether produced by a deterministic analyzer or the AI
 * engine. Every published finding must satisfy this schema; anything that
 * fails validation is dropped before it can reach a pull request.
 *
 * Line numbers refer to the head revision of the pull request. `resourceUrl`
 * is optional and must only ever be attached after the finding is established
 * (Phase 9 expands this into structured learning resources).
 */
export const FindingSchema = z
  .object({
    /** Stable rule identifier, e.g. `SEC-INPUT-001`. */
    ruleId: z
      .string()
      .min(3)
      .max(64)
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, 'ruleId must be alphanumeric with . _ - separators'),

    category: FindingCategorySchema,
    severity: SeveritySchema,

    /** 0..1, independent of severity. Findings below the configured threshold are suppressed. */
    confidence: z.number().min(0).max(1),

    /** Repo-relative POSIX path into the reviewed repository. */
    filePath: z
      .string()
      .min(1)
      .max(512)
      .refine((p) => !p.startsWith('/'), 'filePath must be repo-relative, not absolute')
      .refine((p) => !p.includes('\\'), 'filePath must use POSIX separators')
      .refine(
        (p) => !p.split('/').includes('..'),
        'filePath must not traverse outside the repository',
      ),

    startLine: z.number().int().min(1),
    endLine: z.number().int().min(1),

    title: z.string().min(5).max(120),
    explanation: z.string().min(10).max(4000),
    /** Concrete evidence backing the claim — a code excerpt, analyzer output, or observed behavior. */
    evidence: z.string().min(1).max(4000),
    recommendation: z.string().min(1).max(4000),

    /** Deduplication fingerprint; assigned by the pipeline (Phase 7), optional at creation. */
    fingerprint: z.string().min(8).max(128).optional(),

    /** Learning resource, attached after the finding is established. Never treated as evidence. */
    resourceUrl: z.string().url().max(2048).optional(),
  })
  .refine((finding) => finding.endLine >= finding.startLine, {
    message: 'endLine must be greater than or equal to startLine',
    path: ['endLine'],
  });

export type Finding = z.infer<typeof FindingSchema>;

/**
 * Validates an untrusted finding-shaped value and returns the parsed result.
 * Throws a ZodError with structured issues on failure; callers decide whether
 * that means "reject quietly" or "alert".
 */
export function parseFinding(value: unknown): Finding {
  return FindingSchema.parse(value);
}
