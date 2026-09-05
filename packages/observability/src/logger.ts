import pino, { type DestinationStream, type Logger } from 'pino';

export type { Logger };

/**
 * Log property paths that are redacted on every log line. This is a denylist
 * for accidental credential leakage; the primary control is that source code
 * and diffs are never passed to the logger in the first place (enforced by
 * review of call sites, with deeper redaction helpers landing in Phase 6).
 */
export const REDACTED_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'password',
  'token',
  'secret',
  'signature',
  'privateKey',
  'private_key',
  'webhookSecret',
  'webhook_secret',
  'accessToken',
  'access_token',
  'installationToken',
  '*.password',
  '*.token',
  '*.secret',
  '*.signature',
  '*.privateKey',
  '*.private_key',
  '*.webhookSecret',
  '*.webhook_secret',
  '*.accessToken',
  '*.access_token',
  '*.installationToken',
] as const;

export interface LoggerOptions {
  level: string;
  /** Pretty-print for local development only. Never enable in deployed environments. */
  pretty?: boolean;
  /** Fields attached to every log line: service name, environment, version. */
  base?: pino.LoggerOptions['base'];
  /** Stream override for tests. */
  destination?: DestinationStream;
}

/**
 * Creates the application logger. Deployed environments write JSON to stdout;
 * Lambda and most container runtimes forward that to the platform's log store.
 */
export function createLogger(options: LoggerOptions): Logger {
  const { level, pretty = false, base, destination } = options;

  const stream: DestinationStream | undefined = destination;

  if (pretty && stream === undefined) {
    // Local development only; the transport runs pino-pretty in a worker thread.
    return pino({
      level,
      base,
      redact: { paths: [...REDACTED_PATHS], censor: '[REDACTED]' },
      transport: { target: 'pino-pretty', options: { colorize: true } },
    });
  }

  return pino(
    {
      level,
      base,
      redact: { paths: [...REDACTED_PATHS], censor: '[REDACTED]' },
    },
    stream,
  );
}
