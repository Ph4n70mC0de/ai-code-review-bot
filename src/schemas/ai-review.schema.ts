import { z } from 'zod';
import { buildStableFindingId, type CandidateFinding } from '../domain/finding/types.js';
import { redactCodeSnippet } from '../shared/redaction.js';
import {
  CandidateFindingSchema,
  FindingCategorySchema,
  FindingSeveritySchema,
} from './finding.schema.js';

export const AiRawFindingSchema = z
  .object({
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
    requires_human_confirmation: z.literal(true),
  })
  .strict()
  .superRefine((finding, ctx) => {
    if (finding.line_end < finding.line_start) {
      ctx.addIssue({
        code: 'custom',
        path: ['line_end'],
        message: 'line_end must be greater than or equal to line_start.',
      });
    }
  });

export type AiRawFinding = z.infer<typeof AiRawFindingSchema>;

export const AiReviewOutputSchema = z
  .object({
    schema_version: z.literal('1.0'),
    summary: z.string().trim().min(1).max(2000),
    abstained: z.boolean(),
    abstention_reason: z.string().trim().min(1).max(500).nullable(),
    findings: z.array(AiRawFindingSchema).max(25),
  })
  .strict()
  .superRefine((output, ctx) => {
    if (output.abstained && output.findings.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['findings'],
        message: 'findings must be empty when abstained is true.',
      });
    }

    if (output.abstained && output.abstention_reason === null) {
      ctx.addIssue({
        code: 'custom',
        path: ['abstention_reason'],
        message: 'abstention_reason is required when abstained is true.',
      });
    }

    if (!output.abstained && output.abstention_reason !== null) {
      ctx.addIssue({
        code: 'custom',
        path: ['abstention_reason'],
        message: 'abstention_reason must be null when abstained is false.',
      });
    }
  });

export type AiReviewOutput = z.infer<typeof AiReviewOutputSchema>;

/**
 * Strict JSON Schema passed to OpenAI Responses API `text.format`.
 */
export const OPENAI_REVIEW_OUTPUT_JSON_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['schema_version', 'summary', 'abstained', 'abstention_reason', 'findings'],
  properties: {
    schema_version: {
      type: 'string',
      enum: ['1.0'],
    },
    summary: {
      type: 'string',
    },
    abstained: {
      type: 'boolean',
    },
    abstention_reason: {
      type: ['string', 'null'],
    },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: [
          'category',
          'severity',
          'confidence',
          'title',
          'path',
          'line_start',
          'line_end',
          'side',
          'evidence',
          'problem',
          'impact',
          'recommendation',
          'code_example',
          'cwe_id',
          'owasp_reference',
          'resource_ids',
          'requires_human_confirmation',
        ],
        properties: {
          category: {
            type: 'string',
            enum: [
              'correctness',
              'security',
              'performance',
              'reliability',
              'maintainability',
              'testing',
              'api_design',
            ],
          },
          severity: {
            type: 'string',
            enum: ['critical', 'high', 'medium', 'low', 'informational'],
          },
          confidence: {
            type: 'number',
          },
          title: {
            type: 'string',
          },
          path: {
            type: 'string',
          },
          line_start: {
            type: 'integer',
          },
          line_end: {
            type: 'integer',
          },
          side: {
            type: 'string',
            enum: ['LEFT', 'RIGHT'],
          },
          evidence: {
            type: 'string',
          },
          problem: {
            type: 'string',
          },
          impact: {
            type: 'string',
          },
          recommendation: {
            type: 'string',
          },
          code_example: {
            type: ['string', 'null'],
          },
          cwe_id: {
            type: ['string', 'null'],
          },
          owasp_reference: {
            type: ['string', 'null'],
          },
          resource_ids: {
            type: 'array',
            items: {
              type: 'string',
            },
          },
          requires_human_confirmation: {
            type: 'boolean',
            enum: [true],
          },
        },
      },
    },
  },
} as const;

function slugifyTitle(title: string): string {
  const normalized = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);

  return normalized.length > 0 ? normalized : 'finding';
}

/**
 * Normalizes a schema-validated AI finding into the shared CandidateFinding contract.
 */
export function normalizeAiFindingToCandidate(raw: AiRawFinding): CandidateFinding {
  const ruleId = (raw.cwe_id ?? `ai.${raw.category}.${slugifyTitle(raw.title)}`).slice(0, 128);
  const findingId = buildStableFindingId({
    ruleId,
    path: raw.path,
    lineStart: raw.line_start,
    category: raw.category,
  });

  const candidate: CandidateFinding = {
    schema_version: '1.0',
    finding_id: findingId,
    rule_id: ruleId,
    category: raw.category,
    severity: raw.severity,
    confidence: raw.confidence,
    title: redactCodeSnippet(raw.title).slice(0, 200),
    path: raw.path.replace(/\\/g, '/'),
    line_start: raw.line_start,
    line_end: raw.line_end,
    side: raw.side,
    evidence: redactCodeSnippet(raw.evidence).slice(0, 1000),
    problem: redactCodeSnippet(raw.problem).slice(0, 1000),
    impact: redactCodeSnippet(raw.impact).slice(0, 1000),
    recommendation: redactCodeSnippet(raw.recommendation).slice(0, 1500),
    code_example:
      raw.code_example !== null ? redactCodeSnippet(raw.code_example).slice(0, 2000) : null,
    cwe_id: raw.cwe_id,
    owasp_reference: raw.owasp_reference,
    resource_ids: raw.resource_ids,
    source: ['ai'],
    requires_human_confirmation: true,
  };

  return CandidateFindingSchema.parse(candidate);
}
