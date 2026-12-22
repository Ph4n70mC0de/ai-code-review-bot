import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDbWebhookRepository } from '../adapters/persistence/dynamodb-webhook.repository.js';
import { SecretsManagerWebhookSecretProvider } from '../adapters/secrets/secrets-manager-webhook-secret.provider.js';
import { WebhookIngestionService } from '../application/webhook/webhook-ingestion.service.js';
import { loadBaseConfig } from '../shared/config.js';
import { isAppError, toExternalErrorPayload } from '../shared/errors.js';
import { createLogger, type Logger } from '../shared/logger.js';
import { createMetricsEmitter } from '../shared/metrics.js';

export interface HttpApiGatewayEventV2 {
  routeKey?: string | undefined;
  rawPath?: string | undefined;
  headers?: Record<string, string | undefined> | undefined;
  body?: string | undefined;
  isBase64Encoded?: boolean | undefined;
  requestContext?: {
    http?: {
      method?: string | undefined;
      path?: string | undefined;
    };
  };
}

export interface HttpApiGatewayResultV2 {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
}

export interface WebhookHandlerDeps {
  readonly ingestionService: Pick<WebhookIngestionService, 'ingest'>;
  readonly logger?: Logger | undefined;
}

function jsonResponse(statusCode: number, payload: unknown): HttpApiGatewayResultV2 {
  return {
    statusCode,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  };
}

function getRequiredEnv(name: string): string {
  const val = process.env[name];
  if (!val || val.trim().length === 0) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val.trim();
}

let cachedDefaultHandler:
  ((event: HttpApiGatewayEventV2) => Promise<HttpApiGatewayResultV2>) | null = null;

/**
 * Creates the HTTP API webhook handler with injected ingestion service.
 */
export function createWebhookHandler(
  deps: WebhookHandlerDeps,
): (event: HttpApiGatewayEventV2) => Promise<HttpApiGatewayResultV2> {
  const logger = deps.logger ?? createLogger({ baseContext: { component: 'webhook-handler' } });

  return async (event: HttpApiGatewayEventV2): Promise<HttpApiGatewayResultV2> => {
    const method = (event.requestContext?.http?.method ?? 'UNKNOWN').toUpperCase();
    const path = event.rawPath ?? event.requestContext?.http?.path ?? '';

    if (method === 'GET' && path === '/health') {
      return jsonResponse(200, { status: 'ok' });
    }

    if (method !== 'POST' || path !== '/webhooks/github') {
      return jsonResponse(404, { code: 'NOT_FOUND', message: 'Route not found.' });
    }

    try {
      const result = await deps.ingestionService.ingest({
        headers: event.headers,
        body: event.body,
        isBase64Encoded: event.isBase64Encoded ?? false,
      });

      return jsonResponse(result.statusCode, {
        outcome: result.outcome,
        correlation_id: result.correlationId,
        delivery_id: result.deliveryId,
        ...(result.reviewId !== undefined ? { review_id: result.reviewId } : {}),
        ...(result.reason !== undefined ? { reason: result.reason } : {}),
      });
    } catch (error) {
      const statusCode =
        isAppError(error) && error.statusCode !== undefined ? error.statusCode : 500;
      if (statusCode >= 500) {
        logger.error('Unhandled webhook ingestion error', { error });
      }
      return jsonResponse(statusCode, toExternalErrorPayload(error));
    }
  };
}

function getDefaultHandler(): (event: HttpApiGatewayEventV2) => Promise<HttpApiGatewayResultV2> {
  if (cachedDefaultHandler) {
    return cachedDefaultHandler;
  }

  const baseConfig = loadBaseConfig();
  const logger = createLogger({
    level: baseConfig.logLevel,
    baseContext: { component: 'webhook-handler', app_env: baseConfig.appEnv },
  });

  const docClient = DynamoDBDocumentClient.from(
    new DynamoDBClient({ region: baseConfig.awsRegion }),
  );
  const repository = new DynamoDbWebhookRepository({
    docClient,
    tableName: getRequiredEnv('TABLE_NAME'),
  });
  const secretProvider = new SecretsManagerWebhookSecretProvider({
    client: new SecretsManagerClient({ region: baseConfig.awsRegion }),
    secretArn: getRequiredEnv('GITHUB_WEBHOOK_SECRET_ARN'),
  });

  const metrics = createMetricsEmitter({ environment: baseConfig.appEnv });
  const ingestionService = new WebhookIngestionService({
    secretProvider,
    repository,
    reviewProfileVersion: baseConfig.reviewProfileVersion,
    logger,
    metrics,
  });

  cachedDefaultHandler = createWebhookHandler({ ingestionService, logger });
  return cachedDefaultHandler;
}

/**
 * AWS Lambda entrypoint for API Gateway HTTP API (`GET /health` and `POST /webhooks/github`).
 */
export async function handler(event: HttpApiGatewayEventV2): Promise<HttpApiGatewayResultV2> {
  return getDefaultHandler()(event);
}
