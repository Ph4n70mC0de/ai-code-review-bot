import { z } from 'zod';

export type DeployEnvironmentName = 'development' | 'staging' | 'production';
export type StackRemovalPolicy = 'destroy' | 'retain';

export interface EnvironmentConfig {
  readonly envName: DeployEnvironmentName;
  readonly awsRegion: string;
  readonly webhookLambdaTimeoutSeconds: number;
  readonly outboxDispatcherTimeoutSeconds: number;
  readonly outboxReconcilerTimeoutSeconds: number;
  readonly workerLambdaTimeoutSeconds: number;
  readonly sqsVisibilityTimeoutSeconds: number;
  readonly sqsMaxReceiveCount: number;
  readonly workerBatchSize: number;
  readonly workerMaxConcurrency: number;
  readonly outboxReconcileScheduleMinutes: number;
  readonly logRetentionDays: 14 | 30 | 90;
  readonly enableArtifactsBucket: boolean;
  readonly queueAgeAlarmSeconds: number;
  readonly removalPolicy: StackRemovalPolicy;
  readonly pointInTimeRecovery: boolean;
  readonly apiThrottleRateLimit: number;
  readonly apiThrottleBurstLimit: number;
  readonly openaiModel: string;
  readonly alertEmail?: string | undefined;
}

const EnvironmentConfigSchema = z
  .object({
    envName: z.enum(['development', 'staging', 'production']),
    awsRegion: z.string().trim().min(1, 'awsRegion must not be empty'),
    webhookLambdaTimeoutSeconds: z.number().int().min(3).max(29),
    outboxDispatcherTimeoutSeconds: z.number().int().min(5).max(300),
    outboxReconcilerTimeoutSeconds: z.number().int().min(5).max(300),
    workerLambdaTimeoutSeconds: z.number().int().min(10).max(900),
    sqsVisibilityTimeoutSeconds: z.number().int().min(60).max(43200),
    sqsMaxReceiveCount: z.number().int().min(1).max(20),
    workerBatchSize: z.number().int().min(1).max(10),
    workerMaxConcurrency: z.number().int().min(2).max(1000),
    outboxReconcileScheduleMinutes: z.number().int().min(1).max(60),
    logRetentionDays: z.union([z.literal(14), z.literal(30), z.literal(90)]),
    enableArtifactsBucket: z.boolean(),
    queueAgeAlarmSeconds: z.number().int().min(60),
    removalPolicy: z.enum(['destroy', 'retain']),
    pointInTimeRecovery: z.boolean(),
    apiThrottleRateLimit: z.number().int().min(1),
    apiThrottleBurstLimit: z.number().int().min(1),
    openaiModel: z.string().trim().min(1),
    alertEmail: z.email().optional(),
  })
  .superRefine((cfg, ctx) => {
    const minimumVisibilityTimeout = cfg.workerLambdaTimeoutSeconds * 6;
    if (cfg.sqsVisibilityTimeoutSeconds < minimumVisibilityTimeout) {
      ctx.addIssue({
        code: 'custom',
        path: ['sqsVisibilityTimeoutSeconds'],
        message: `SQS visibility timeout (${String(cfg.sqsVisibilityTimeoutSeconds)}s) must be at least 6x worker Lambda timeout (${String(minimumVisibilityTimeout)}s).`,
      });
    }
  });

const ENVIRONMENT_PRESETS: Readonly<Record<DeployEnvironmentName, EnvironmentConfig>> = {
  development: {
    envName: 'development',
    awsRegion: 'us-east-1',
    webhookLambdaTimeoutSeconds: 10,
    outboxDispatcherTimeoutSeconds: 30,
    outboxReconcilerTimeoutSeconds: 60,
    workerLambdaTimeoutSeconds: 120,
    sqsVisibilityTimeoutSeconds: 720,
    sqsMaxReceiveCount: 5,
    workerBatchSize: 5,
    workerMaxConcurrency: 5,
    outboxReconcileScheduleMinutes: 5,
    logRetentionDays: 14,
    enableArtifactsBucket: false,
    queueAgeAlarmSeconds: 300,
    removalPolicy: 'destroy',
    pointInTimeRecovery: false,
    apiThrottleRateLimit: 20,
    apiThrottleBurstLimit: 50,
    openaiModel: 'gpt-4.1-mini',
  },
  staging: {
    envName: 'staging',
    awsRegion: 'us-east-1',
    webhookLambdaTimeoutSeconds: 10,
    outboxDispatcherTimeoutSeconds: 30,
    outboxReconcilerTimeoutSeconds: 60,
    workerLambdaTimeoutSeconds: 120,
    sqsVisibilityTimeoutSeconds: 720,
    sqsMaxReceiveCount: 5,
    workerBatchSize: 5,
    workerMaxConcurrency: 10,
    outboxReconcileScheduleMinutes: 5,
    logRetentionDays: 30,
    enableArtifactsBucket: false,
    queueAgeAlarmSeconds: 300,
    removalPolicy: 'retain',
    pointInTimeRecovery: true,
    apiThrottleRateLimit: 50,
    apiThrottleBurstLimit: 100,
    openaiModel: 'gpt-4.1-mini',
  },
  production: {
    envName: 'production',
    awsRegion: 'us-east-1',
    webhookLambdaTimeoutSeconds: 10,
    outboxDispatcherTimeoutSeconds: 30,
    outboxReconcilerTimeoutSeconds: 60,
    workerLambdaTimeoutSeconds: 120,
    sqsVisibilityTimeoutSeconds: 720,
    sqsMaxReceiveCount: 5,
    workerBatchSize: 5,
    workerMaxConcurrency: 20,
    outboxReconcileScheduleMinutes: 5,
    logRetentionDays: 90,
    enableArtifactsBucket: false,
    queueAgeAlarmSeconds: 300,
    removalPolicy: 'retain',
    pointInTimeRecovery: true,
    apiThrottleRateLimit: 100,
    apiThrottleBurstLimit: 200,
    openaiModel: 'gpt-4.1-mini',
  },
};

/**
 * Validates deployment configuration and cross-resource safety invariants.
 */
export function validateEnvironmentConfig(config: EnvironmentConfig): EnvironmentConfig {
  return EnvironmentConfigSchema.parse(config);
}

/**
 * Returns the validated environment preset for development, staging, or production.
 */
export function getEnvironmentConfig(envName: string = 'development'): EnvironmentConfig {
  const parsedName = z.enum(['development', 'staging', 'production']).parse(envName);
  return validateEnvironmentConfig(ENVIRONMENT_PRESETS[parsedName]);
}
