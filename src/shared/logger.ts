import { randomUUID } from 'node:crypto';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogContext = Record<string, unknown>;
export type LogSink = (line: string) => void;

export interface LoggerOptions {
  level?: LogLevel | undefined;
  baseContext?: LogContext | undefined;
  sink?: LogSink | undefined;
}

export interface Logger {
  debug(message: string, context?: LogContext): void;
  info(message: string, context?: LogContext): void;
  warn(message: string, context?: LogContext): void;
  error(message: string, context?: LogContext): void;
  child(extraContext: LogContext): Logger;
}

const LOG_LEVEL_WEIGHT: Readonly<Record<LogLevel, number>> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

const REDACTED_VALUE = '[REDACTED]';
const MAX_REDACTION_DEPTH = 12;

const SENSITIVE_KEY_PATTERN =
  /^(authorization|token|secret|private[_-]?key|api[_-]?key|password|signature|cookie|jwt|x[_-]hub[_-]signature[_-]256|credential)$/i;

const SENSITIVE_KEY_SUBSTRING_PATTERN =
  /(token|secret|private[_-]?key|api[_-]?key|password|signature|credential|cookie|jwt|authorization|access[_-]?key)/i;

const TOKEN_COUNT_TELEMETRY_KEY_PATTERN =
  /(?:^|_)(?:input|output|total|estimated|max_input|max_output)_tokens$/i;

const SECRET_VALUE_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:(?!-----BEGIN )[\s\S])*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:(?:\\r)?\\n[+\- \t]*(?:Proc-Type:[^\\"\r\n]*|DEK-Info:[^\\"\r\n]*|[A-Za-z0-9+/=]{8,}))+/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----(?:[\r\n]+[+\- \t]*(?:Proc-Type:[^\r\n]*|DEK-Info:[^\r\n]*|[A-Za-z0-9+/=]{16,}))+/g,
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g,
  /(?:gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,})/g,
  /(?<![A-Za-z0-9-])sk-(?:proj-)?[A-Za-z0-9_-]{16,}/g,
  /(?:AKIA|ASIA)[0-9A-Z]{16}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  /\bBearer\s+\S+/gi,
];

function isSensitiveKey(key: string, value?: unknown): boolean {
  if (typeof value === 'number' && TOKEN_COUNT_TELEMETRY_KEY_PATTERN.test(key)) {
    return false;
  }
  return SENSITIVE_KEY_PATTERN.test(key) || SENSITIVE_KEY_SUBSTRING_PATTERN.test(key);
}

function redactStringSecrets(input: string): string {
  let result = input;
  for (const pattern of SECRET_VALUE_PATTERNS) {
    result = result.replace(pattern, REDACTED_VALUE);
  }
  return result;
}

function sanitizeValue(value: unknown, seen: WeakSet<object>, depth: number): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (typeof value === 'string') {
    return redactStringSecrets(value);
  }

  if (typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'bigint') {
    return value.toString();
  }

  if (value instanceof Date) {
    return value.toISOString();
  }

  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactStringSecrets(value.message),
    };
  }

  if (typeof value !== 'object') {
    return REDACTED_VALUE;
  }

  if (seen.has(value)) {
    return '[Circular]';
  }

  if (depth >= MAX_REDACTION_DEPTH) {
    return '[MaxDepth]';
  }

  seen.add(value);

  try {
    if (Array.isArray(value)) {
      return value.map((item) => sanitizeValue(item, seen, depth + 1));
    }

    const sanitized: Record<string, unknown> = {};
    for (const [key, entryValue] of Object.entries(value)) {
      if (isSensitiveKey(key, entryValue)) {
        sanitized[key] = REDACTED_VALUE;
      } else {
        sanitized[key] = sanitizeValue(entryValue, seen, depth + 1);
      }
    }
    return sanitized;
  } finally {
    seen.delete(value);
  }
}

/**
 * Generates a UUID v4 correlation identifier for end-to-end request and job tracing.
 */
export function createCorrelationId(): string {
  return randomUUID();
}

/**
 * Deeply redacts sensitive keys, tokens, PEM private keys, and credentials from values.
 */
export function redactSensitiveData(value: unknown): unknown {
  return sanitizeValue(value, new WeakSet(), 0);
}

/**
 * Creates a structured JSON logger that enforces level filtering and automatic secret redaction.
 */
export function createLogger(options: LoggerOptions = {}): Logger {
  const minLevel: LogLevel = options.level ?? 'info';
  const minWeight = LOG_LEVEL_WEIGHT[minLevel];
  const baseContext: LogContext = options.baseContext ?? {};
  const sink: LogSink =
    options.sink ??
    ((line: string) => {
      process.stdout.write(`${line}\n`);
    });

  const emit = (level: LogLevel, message: string, context?: LogContext): void => {
    if (LOG_LEVEL_WEIGHT[level] < minWeight) {
      return;
    }

    const mergedContext: Record<string, unknown> = {
      ...baseContext,
      ...(context ?? {}),
    };

    const sanitizedContext = redactSensitiveData(mergedContext);
    const contextRecord =
      sanitizedContext !== null &&
      typeof sanitizedContext === 'object' &&
      !Array.isArray(sanitizedContext)
        ? (sanitizedContext as Record<string, unknown>)
        : {};

    const entry = {
      ...contextRecord,
      timestamp: new Date().toISOString(),
      level,
      message: redactStringSecrets(message),
    };

    sink(JSON.stringify(entry));
  };

  return {
    debug(message: string, context?: LogContext): void {
      emit('debug', message, context);
    },
    info(message: string, context?: LogContext): void {
      emit('info', message, context);
    },
    warn(message: string, context?: LogContext): void {
      emit('warn', message, context);
    },
    error(message: string, context?: LogContext): void {
      emit('error', message, context);
    },
    child(extraContext: LogContext): Logger {
      return createLogger({
        level: minLevel,
        baseContext: { ...baseContext, ...extraContext },
        sink,
      });
    },
  };
}
