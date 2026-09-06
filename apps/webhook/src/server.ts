import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { loadConfig } from '@acrb/config';
import { createLogger } from '@acrb/observability';
import {
  createDynamoDBClient,
  createSqsClient,
  DynamoDBJobStore,
  InMemoryJobStore,
  InMemoryQueue,
  SqsJobQueue,
  type JobStore,
  type ReviewJobQueue,
} from '@acrb/review-domain';
import { handleWebhookEvent } from './handler.js';

/**
 * Local development server. Wraps the same handler the Lambda runtime calls.
 * Uses in-memory store/queue when AWS settings are absent so the receiver
 * runs locally without cloud dependencies; deployed traffic (Phase 3
 * Terraform) uses DynamoDB and SQS.
 */
export function startServer(): Server {
  const config = loadConfig();
  const log = createLogger({
    level: config.logLevel,
    pretty: config.logPretty,
    base: { service: 'webhook', env: config.nodeEnv },
  });

  let jobStore: JobStore;
  let queue: ReviewJobQueue;
  if (config.awsRegion && config.jobsTableName && config.reviewQueueUrl) {
    jobStore = new DynamoDBJobStore(createDynamoDBClient(config.awsRegion), config.jobsTableName);
    queue = new SqsJobQueue(createSqsClient(config.awsRegion), config.reviewQueueUrl);
    log.info({ table: config.jobsTableName }, 'using DynamoDB job store and SQS queue');
  } else {
    jobStore = new InMemoryJobStore();
    queue = new InMemoryQueue();
    log.warn('AWS settings absent; using in-memory store and queue (state is lost on exit)');
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(chunk as Buffer);
    }
    const body = Buffer.concat(chunks).toString('utf8');

    const result = await handleWebhookEvent(
      {
        headers: req.headers,
        body,
        isBase64Encoded: false,
      },
      log,
      { webhookSecret: config.githubWebhookSecret, jobStore, queue },
    );

    res.statusCode = result.statusCode;
    res.setHeader('content-type', 'application/json');
    res.end(result.body);
  });

  server.listen(config.port, () => {
    log.info({ port: config.port }, 'webhook receiver listening');
  });

  const shutdown = (): void => {
    log.info('shutting down');
    server.close(() => process.exit(0));
    // Force-exit if connections do not drain promptly.
    setTimeout(() => process.exit(1), 5000).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return server;
}

// Only auto-start when run directly (tsx watch apps/webhook/src/server.ts).
// Guarded on the resolved path so it also works under tsx on Windows.
if (process.argv[1]?.replace(/\\/g, '/').endsWith('apps/webhook/src/server.ts')) {
  startServer();
}
