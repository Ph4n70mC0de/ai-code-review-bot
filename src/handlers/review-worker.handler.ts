import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { OpenAIReviewProvider } from '../adapters/ai/openai-review.provider.js';
import { CachedOctokitInstallationTokenProvider } from '../adapters/github/installation-token.provider.js';
import { OctokitGitHubClient } from '../adapters/github/octokit-github.client.js';
import { DynamoDbReviewJobRepository } from '../adapters/persistence/dynamodb-review-job.repository.js';
import { CuratedLearningResourceCatalogue } from '../adapters/resources/curated-learning-resource.catalogue.js';
import { BuiltInStaticAnalyzer } from '../adapters/scanner/builtin-analyzer.js';
import { HybridStaticAnalyzer } from '../adapters/scanner/hybrid-static-analyzer.js';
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
}): ReviewPipeline {
  const env = params.env ?? process.env;
  const controls = loadOperationalControls(env);
  const secretsClient = new SecretsManagerClient({ region: params.baseConfig.awsRegion });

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
  });

  const builtInAnalyzer = new BuiltInStaticAnalyzer({ logger: params.logger });
  const semgrepAdapter =
    env['ENABLE_SEMGREP'] === 'true' ? new SemgrepAdapter({ logger: params.logger }) : undefined;
  const staticAnalyzer = new HybridStaticAnalyzer({
    builtInAnalyzer,
    ...(semgrepAdapter !== undefined ? { semgrepAdapter } : {}),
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
    maxEstimatedCostUsd: controls.maxCostPerReviewUsd,
    aiAnalysisEnabled: controls.aiAnalysisEnabled,
    budgetTracker: new CostBudgetTracker({
      maxWeeklyBudgetUsd: controls.maxWeeklyBudgetUsd,
    }),
    logger: params.logger,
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
  });

  return new DefaultReviewPipeline({
    githubClient,
    prContextService,
    aiReviewService,
    findingValidationService,
    publisher,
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
  const logger = createLogger({
    level: baseConfig.logLevel,
    baseContext: { component: 'review-worker', app_env: baseConfig.appEnv },
  });

  const docClient = DynamoDBDocumentClient.from(
    new DynamoDBClient({ region: baseConfig.awsRegion }),
  );
  const repository = new DynamoDbReviewJobRepository({
    docClient,
    tableName: getRequiredEnv('TABLE_NAME'),
  });

  const pipeline = buildProductionReviewPipeline({
    baseConfig,
    logger,
  });

  const workerService = new ReviewWorkerService({
    repository,
    pipeline,
    logger,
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
