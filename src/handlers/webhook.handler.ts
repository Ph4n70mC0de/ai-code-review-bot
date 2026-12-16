import { createCorrelationId, createLogger } from '../shared/logger.js';

export interface HttpApiGatewayEventV2 {
  routeKey?: string | undefined;
  rawPath?: string | undefined;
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

const logger = createLogger({ baseContext: { component: 'webhook-handler' } });

/**
 * Milestone B entrypoint for API Gateway HTTP API (`GET /health` and `POST /webhooks/github`).
 * Webhook signature verification and transactional outbox ingestion are implemented in Milestone C.
 */
export async function handler(event: HttpApiGatewayEventV2): Promise<HttpApiGatewayResultV2> {
  const correlationId = createCorrelationId();
  const method = event.requestContext?.http?.method ?? 'UNKNOWN';
  const path = event.rawPath ?? event.requestContext?.http?.path ?? '';

  if (method === 'GET' && path === '/health') {
    return Promise.resolve({
      statusCode: 200,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'ok' }),
    });
  }

  logger.info('Webhook endpoint invoked before Milestone C activation', {
    correlation_id: correlationId,
    method,
    path,
  });

  return Promise.resolve({
    statusCode: 501,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: 'NOT_IMPLEMENTED',
      message: 'Webhook processing will be enabled in Milestone C.',
    }),
  });
}
