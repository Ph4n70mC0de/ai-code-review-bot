import { z } from 'zod';

export type AppEnvironment = 'development' | 'staging' | 'production';
export type SupportedLanguage = 'typescript' | 'javascript' | 'python';

const DEFAULT_SUPPORTED_LANGUAGES: readonly SupportedLanguage[] = Object.freeze([
  'typescript',
  'javascript',
  'python',
]);

const optionalTrimmedString = z
  .string()
  .optional()
  .transform((val) => {
    if (val === undefined) {
      return undefined;
    }
    const trimmed = val.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  });

export const BaseConfigSchema = z.object({
  appEnv: z.enum(['development', 'staging', 'production']).default('development'),
  awsRegion: z.string().trim().min(1, 'AWS_REGION must not be empty').default('us-east-1'),
  logLevel: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  reviewProfileVersion: z.string().trim().min(1).default('1.0.0'),
  supportedLanguages: z
    .array(z.enum(['typescript', 'javascript', 'python']))
    .readonly()
    .default(DEFAULT_SUPPORTED_LANGUAGES),
  openaiModel: optionalTrimmedString,
});

export type BaseConfig = Readonly<z.infer<typeof BaseConfigSchema>>;

/**
 * Parses and freezes non-secret runtime defaults from environment variables.
 * Secret credentials (GitHub App private key, webhook secret, OPENAI_API_KEY)
 * are intentionally excluded and loaded via AWS Secrets Manager in deployed environments.
 */
export function loadBaseConfig(env: NodeJS.ProcessEnv = process.env): BaseConfig {
  const parsed = BaseConfigSchema.parse({
    appEnv: env['APP_ENV'],
    awsRegion: env['AWS_REGION'],
    logLevel: env['LOG_LEVEL'],
    reviewProfileVersion: env['REVIEW_PROFILE_VERSION'],
    openaiModel: env['OPENAI_MODEL'],
  });

  return Object.freeze({
    ...parsed,
    supportedLanguages: Object.freeze([...parsed.supportedLanguages]),
  });
}
