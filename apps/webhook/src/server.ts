import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { loadConfig } from '@acrb/config';
import { createLogger } from '@acrb/observability';
import { handleWebhookEvent } from './handler.js';

/**
 * Local development server. It wraps the same handler the Lambda runtime
 * calls, so behavior tested here matches the deployed receiver. Not intended
 * for production use — deployed traffic arrives through API Gateway (Phase 3).
 */
export function startServer(): Server {
  const config = loadConfig();
  const log = createLogger({
    level: config.logLevel,
    pretty: config.logPretty,
    base: { service: 'webhook', env: config.nodeEnv },
  });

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
      { webhookSecret: config.githubWebhookSecret },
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
