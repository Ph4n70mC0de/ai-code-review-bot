import { z } from 'zod';

export const FindingCategorySchema = z.enum([
  'correctness',
  'security',
  'performance',
  'reliability',
  'maintainability',
  'testing',
  'api_design',
]);

export const FindingSeveritySchema = z.enum(['critical', 'high', 'medium', 'low', 'informational']);

export const FindingSourceSchema = z.enum(['ai', 'static-analysis']);

export const CandidateFindingSchema = z
  .object({
    schema_version: z.literal('1.0'),
    finding_id: z.string().trim().min(1).max(128),
    rule_id: z.string().trim().min(1).max(128).optional(),
    category: FindingCategorySchema,
    severity: FindingSeveritySchema,
    confidence: z.number().min(0).max(1),
    title: z.string().trim().min(1).max(200),
    path: z.string().trim().min(1).max(500),
    line_start: z.number().int().positive(),
    line_end: z.number().int().positive(),
    side: z.enum(['LEFT', 'RIGHT']),
    evidence: z.string().trim().min(1).max(1000),
    problem: z.string().trim().min(1).max(1000),
    impact: z.string().trim().min(1).max(1000),
    recommendation: z.string().trim().min(1).max(1500),
    code_example: z.string().max(2000).nullable(),
    cwe_id: z
      .string()
      .regex(/^CWE-\d+$/)
      .nullable(),
    owasp_reference: z.string().trim().min(1).max(120).nullable(),
    resource_ids: z.array(z.string().trim().min(1).max(100)).max(10),
    source: z.array(FindingSourceSchema).min(1).max(2),
    requires_human_confirmation: z.literal(true),
  })
  .superRefine((finding, ctx) => {
    if (finding.line_end < finding.line_start) {
      ctx.addIssue({
        code: 'custom',
        path: ['line_end'],
        message: 'line_end must be greater than or equal to line_start.',
      });
    }
  });

export type CandidateFindingParsed = z.infer<typeof CandidateFindingSchema>;
