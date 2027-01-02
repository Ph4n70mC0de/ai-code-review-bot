import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { LambdaClient } from '@aws-sdk/client-lambda';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SQSClient } from '@aws-sdk/client-sqs';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { OpenAIReviewProvider } from '../adapters/ai/openai-review.provider.js';
import { CachedOctokitInstallationTokenProvider } from '../adapters/github/installation-token.provider.js';
import { OctokitGitHubClient } from '../adapters/github/octokit-github.client.js';
import { DynamoDbOperationalStore } from '../adapters/persistence/dynamodb-operational-store.js';
import { DynamoDbReviewJobRepository } from '../adapters/persistence/dynamodb-review-job.repository.js';
import { SqsQueueVisibilityAdapter } from '../adapters/queue/sqs-visibility.adapter.js';
import { CuratedLearningResourceCatalogue } from '../adapters/resources/curated-learning-resource.catalogue.js';
import { BuiltInStaticAnalyzer } from '../adapters/scanner/builtin-analyzer.js';
import { HybridStaticAnalyzer } from '../adapters/scanner/hybrid-static-analyzer.js';
import { LambdaStaticAnalyzer } from '../adapters/scanner/lambda-static-analyzer.js';
import { SemgrepAdapter } from '../adapters/scanner/semgrep.adapter.js';
import { SecretsManagerGitHubAppCredentialsProvider } from '../adapters/secrets/secrets-manager-github-app-credentials.provider.js';
import { SecretsManagerOpenAiApiKeyProvider } from '../adapters/secrets/secrets-manager-openai-key.provider.js';
import { GitHubReviewPublisher } from '../application/publication/github-review.publisher.js';
import { AiReviewService } from '../application/review-orchestrator/ai-review.service.js';
import { DefaultReviewPipeline } from '../application/review-orchestrator/default-review.pipeline.js';
import { FindingValidationService } from '../application/review-orchestrator/finding-validation.service.js';
import type { ReviewPipeline } from '../application/review-orchestrator/ports.js';
import { PrContextService } from '../application/review-orchestrator/pr-context.service.js';
import {
  ReviewWorkerService,
  type SqsBatchEvent,
} from '../application/review-orchestrator/review-worker.service.js';
import type { BatchResponse } from '../application/webhook/outbox-dispatcher.service.js';
import {
  CostBudgetTracker,
  loadOperationalControls,
} from '../domain/policies/operational-controls.js';
import { loadBaseConfig, type BaseConfig } from '../shared/config.js';
import { createLogger, type Logger } from '../shared/logger.js';
import { createMetricsEmitter, type MetricsEmitter } from '../shared/metrics.js';

export type { SqsBatchEvent as SqsEvent } from '../application/review-orchestrator/review-worker.service.js';
export type { BatchResponse as SqsBatchResponse } from '../application/webhook/outbox-dispatcher.service.js';

export interface ReviewWorkerHandlerDeps {
  readonly workerService: Pick<ReviewWorkerService, 'processBatch'>;
}

function getRequiredEnv(name: string, env: NodeJS.ProcessEnv = process.env): string {
  const val = env[name];
  if (!val || val.trim().length === 0) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val.trim();
}

/**
 * Composes the production ReviewPipeline wired to AWS Secrets Manager, Octokit,
 * hybrid static analysis, OpenAI Responses API, finding validation, and GitHub publishing.
 */
export function buildProductionReviewPipeline(params: {
  readonly baseConfig: BaseConfig;
  readonly logger: Logger;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly operationalStore?: DynamoDbOperationalStore | undefined;
  readonly metrics?: MetricsEmitter | undefined;
}): ReviewPipeline {
  const env = params.env ?? process.env;
  const controls = loadOperationalControls(env);
  const secretsClient = new SecretsManagerClient({ region: params.baseConfig.awsRegion });
  const metrics = params.metrics ?? createMetricsEmitter({ environment: params.baseConfig.appEnv });

  const githubCredentialsProvider = new SecretsManagerGitHubAppCredentialsProvider({
    client: secretsClient,
    secretArn: getRequiredEnv('GITHUB_APP_PRIVATE_KEY_SECRET_ARN', env),
  });
  const tokenProvider = new CachedOctokitInstallationTokenProvider({
    credentialsProvider: githubCredentialsProvider,
  });
  const githubClient = new OctokitGitHubClient({ tokenProvider });

  const prContextService = new PrContextService({
    githubClient,
    logger: params.logger,
    includeRawContent: env['ENABLE_SEMGREP'] === 'true',
  });

  const scannerFunctionName = env['SCANNER_FUNCTION_NAME']?.trim();
  const staticAnalyzer =
    scannerFunctionName && scannerFunctionName.length > 0
      ? new LambdaStaticAnalyzer({
          lambdaClient: new LambdaClient({ region: params.baseConfig.awsRegion }),
          functionName: scannerFunctionName,
          logger: params.logger,
        })
      : new HybridStaticAnalyzer({
          builtInAnalyzer: new BuiltInStaticAnalyzer({ logger: params.logger }),
          ...(env['ENABLE_SEMGREP'] === 'true'
            ? { semgrepAdapter: new SemgrepAdapter({ logger: params.logger }) }
            : {}),
          logger: params.logger,
        });

  const openAiKeyProvider = new SecretsManagerOpenAiApiKeyProvider({
    client: secretsClient,
    secretArn: getRequiredEnv('OPENAI_API_KEY_SECRET_ARN', env),
  });
  const reviewProvider = new OpenAIReviewProvider({
    apiKeyProvider: openAiKeyProvider,
    model: params.baseConfig.openaiModel,
    logger: params.logger,
  });

  const aiReviewService = new AiReviewService({
    staticAnalyzer,
    reviewProvider,
    defaultMaxModelCalls: controls.maxModelCallsPerReview,
    maxEstimatedCostUsd: controls.maxCostPerReviewUsd,
    aiAnalysisEnabled: controls.aiAnalysisEnabled,
    budgetTracker:
      params.operationalStore ??
      new CostBudgetTracker({
        maxWeeklyBudgetUsd: controls.maxWeeklyBudgetUsd,
      }),
    logger: params.logger,
    metrics,
  });

  const resourceCatalogue = new CuratedLearningResourceCatalogue();
  const findingValidationService = new FindingValidationService({
    resourceCatalogue,
    logger: params.logger,
  });

  const publisher = new GitHubReviewPublisher({
    githubClient,
    inlinePublicationEnabled: controls.inlinePublicationEnabled,
    logger: params.logger,
    metrics,
  });

  return new DefaultReviewPipeline({
    githubClient,
    prContextService,
    aiReviewService,
    findingValidationService,
    publisher,
    emitInProgressCheckRun: env['ENABLE_IN_PROGRESS_CHECK_RUN'] !== 'false',
    ...(params.operationalStore !== undefined
      ? {
          repositoryConfigProvider: params.operationalStore,
          usageRecorder: params.operationalStore,
          findingsRecorder: params.operationalStore,
        }
      : {}),
  });
}

let cachedDefaultHandler: ((event: SqsBatchEvent) => Promise<BatchResponse>) | null = null;

/**
 * Creates the SQS review worker handler with an injected ReviewWorkerService.
 */
export function createReviewWorkerHandler(
  deps: ReviewWorkerHandlerDeps,
): (event: SqsBatchEvent) => Promise<BatchResponse> {
  return async (event: SqsBatchEvent): Promise<BatchResponse> =>
    deps.workerService.processBatch(event);
}

function getDefaultHandler(): (event: SqsBatchEvent) => Promise<BatchResponse> {
  if (cachedDefaultHandler) {
    return cachedDefaultHandler;
  }

  const baseConfig = loadBaseConfig();
  const controls = loadOperationalControls();
  const tableName = getRequiredEnv('TABLE_NAME');
  const logger = createLogger({
    level: baseConfig.logLevel,
    baseContext: { component: 'review-worker', app_env: baseConfig.appEnv },
  });
  const metrics = createMetricsEmitter({ environment: baseConfig.appEnv });

  const docClient = DynamoDBDocumentClient.from(
    new DynamoDBClient({ region: baseConfig.awsRegion }),
  );
  const repository = new DynamoDbReviewJobRepository({
    docClient,
    tableName,
  });
  const operationalStore = new DynamoDbOperationalStore({
    docClient,
    tableName,
    maxReviewsPerInstallationPerHour: controls.maxReviewsPerInstallationPerHour,
    maxWeeklyBudgetUsd: controls.maxWeeklyBudgetUsd,
    maxInstallationWeeklyBudgetUsd: controls.maxInstallationWeeklyBudgetUsd,
  });
  const queueUrl = process.env['REVIEW_QUEUE_URL']?.trim();
  const visibilityAdapter =
    queueUrl && queueUrl.length > 0
      ? new SqsQueueVisibilityAdapter({
          sqsClient: new SQSClient({ region: baseConfig.awsRegion }),
          queueUrl,
        })
      : undefined;

  const pipeline = buildProductionReviewPipeline({
    baseConfig,
    logger,
    operationalStore,
    metrics,
  });

  const workerService = new ReviewWorkerService({
    repository,
    pipeline,
    logger,
    batchTimeBudgetMs: 115_000,
    fairnessLimiter: operationalStore,
    uniquePrTracker: operationalStore,
    isRepositoryConfigEnabled: async (installationId, repositoryId) => {
      const config = await operationalStore.getRepositoryConfig(installationId, repositoryId);
      return config?.enabled !== false;
    },
    metrics,
    ...(visibilityAdapter !== undefined ? { visibilityAdapter } : {}),
  });

  cachedDefaultHandler = createReviewWorkerHandler({ workerService });
  return cachedDefaultHandler;
}

/**
 * AWS Lambda entrypoint for SQS review worker execution.
 */
export async function handler(event: SqsBatchEvent): Promise<BatchResponse> {
  return getDefaultHandler()(event);
}
