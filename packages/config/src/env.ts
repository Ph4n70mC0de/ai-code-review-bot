import { z } from 'zod';

function booleanFromEnv(defaultValue: boolean) {
  return z
    .string()
    .optional()
    .transform((value) => {
      if (value === undefined || value === '') {
        return defaultValue;
      }
      return ['true', '1', 'yes'].includes(value.toLowerCase());
    });
}

/**
 * Environment variables consumed by the service today. Each deployment phase
 * extends this schema as new integrations land (GitHub App credentials arrive
 * in Phase 2, queue and store settings in Phase 3).
 *
 * Invalid values fail fast at startup instead of producing undefined behavior
 * at 3am in a Lambda invocation.
 */
const EnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'staging', 'production']).default('development'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  LOG_PRETTY: booleanFromEnv(false),
  PORT: z.coerce.number().int().min(1).max(65535).default(8080),
  AWS_REGION: z.string().min(1).optional(),

  // GitHub App credentials (Phase 2). All optional at load time so the
  // webhook receiver runs without them locally; individual features validate
  // what they need. GITHUB_PRIVATE_KEY is the PEM content itself — in
  // deployed environments it arrives from the secrets manager, never from a
  // file baked into the image.
  GITHUB_APP_ID: z.string().regex(/^\d+$/, 'must be the numeric GitHub App id').optional(),
  GITHUB_PRIVATE_KEY: z.string().min(1).optional(),
  GITHUB_WEBHOOK_SECRET: z.string().min(16, 'must be at least 16 characters').optional(),

  // Pipeline infrastructure (Phase 3). When absent locally, apps fall back to
  // in-memory store/queue implementations with a startup warning.
  JOBS_TABLE_NAME: z.string().min(1).optional(),
  REVIEW_QUEUE_URL: z.string().url().optional(),
});

export type NodeEnv = z.infer<typeof EnvSchema>['NODE_ENV'];
export type LogLevel = z.infer<typeof EnvSchema>['LOG_LEVEL'];

export interface AppConfig {
  nodeEnv: NodeEnv;
  logLevel: LogLevel;
  logPretty: boolean;
  port: number;
  awsRegion?: string;
  githubAppId?: string;
  githubPrivateKey?: string;
  githubWebhookSecret?: string;
  jobsTableName?: string;
  reviewQueueUrl?: string;
}

export class ConfigError extends Error {
  readonly issues: string[];

  constructor(issues: string[]) {
    super(`Invalid configuration: ${issues.join('; ')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

/**
 * Loads and validates configuration from an environment-like record
 * (defaults to process.env). Throws ConfigError listing every problem found,
 * so a fix does not require one deploy per missing variable.
 */
export function loadConfig(env: Record<string, string | undefined> = process.env): AppConfig {
  const result = EnvSchema.safeParse(env);
  if (!result.success) {
    throw new ConfigError(
      result.error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`),
    );
  }

  const parsed = result.data;
  return {
    nodeEnv: parsed.NODE_ENV,
    logLevel: parsed.LOG_LEVEL,
    logPretty: parsed.LOG_PRETTY,
    port: parsed.PORT,
    ...(parsed.AWS_REGION !== undefined ? { awsRegion: parsed.AWS_REGION } : {}),
    ...(parsed.GITHUB_APP_ID !== undefined ? { githubAppId: parsed.GITHUB_APP_ID } : {}),
    ...(parsed.GITHUB_PRIVATE_KEY !== undefined
      ? { githubPrivateKey: parsed.GITHUB_PRIVATE_KEY }
      : {}),
    ...(parsed.GITHUB_WEBHOOK_SECRET !== undefined
      ? { githubWebhookSecret: parsed.GITHUB_WEBHOOK_SECRET }
      : {}),
    ...(parsed.JOBS_TABLE_NAME !== undefined ? { jobsTableName: parsed.JOBS_TABLE_NAME } : {}),
    ...(parsed.REVIEW_QUEUE_URL !== undefined ? { reviewQueueUrl: parsed.REVIEW_QUEUE_URL } : {}),
  };
}
