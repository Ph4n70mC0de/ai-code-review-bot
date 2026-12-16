import { describe, expect, it } from 'vitest';
import {
  createCorrelationId,
  createLogger,
  redactSensitiveData,
} from '../../../src/shared/logger.js';

describe('shared structured logger and redaction', () => {
  it('generates UUID v4 correlation IDs', () => {
    const id1 = createCorrelationId();
    const id2 = createCorrelationId();

    expect(id1).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(id1).not.toBe(id2);
  });

  it('filters logs below configured level and emits structured JSON with child context', () => {
    const lines: string[] = [];
    const logger = createLogger({
      level: 'info',
      baseContext: { correlation_id: 'corr-1' },
      sink: (line) => {
        lines.push(line);
      },
    });

    logger.debug('should be suppressed', { step: 'debug' });
    logger.info('webhook accepted', { delivery_id: 'del-1' });

    const child = logger.child({ review_id: 'rev-1', installation_id: 42 });
    child.warn('rate limit approaching', { remaining: 5 });

    expect(lines).toHaveLength(2);

    const first = JSON.parse(lines[0] ?? '{}') as Record<string, unknown>;
    expect(first).toMatchObject({
      level: 'info',
      message: 'webhook accepted',
      correlation_id: 'corr-1',
      delivery_id: 'del-1',
    });
    expect(typeof first['timestamp']).toBe('string');

    const second = JSON.parse(lines[1] ?? '{}') as Record<string, unknown>;
    expect(second).toMatchObject({
      level: 'warn',
      message: 'rate limit approaching',
      correlation_id: 'corr-1',
      review_id: 'rev-1',
      installation_id: 42,
      remaining: 5,
    });
  });

  it('deeply redacts sensitive keys and secret patterns in log output', () => {
    const lines: string[] = [];
    const logger = createLogger({
      level: 'debug',
      sink: (line) => {
        lines.push(line);
      },
    });

    logger.error('auth failure', {
      authorization: 'Bearer super-secret-jwt-value',
      nested: {
        private_key: '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAK\n-----END RSA PRIVATE KEY-----',
        apiKey: 'plain-api-key',
        webhookSecret: 'whsec_12345',
        x_hub_signature_256: 'sha256=abcdef',
      },
      inlineGitHubToken:
        'failed with token ghs_1234567890abcdef1234567890 and github_pat_abc123456789',
      inlineOpenAiKey: 'key sk-proj-abcdef1234567890abcdef',
      inlinePem: 'key -----BEGIN PRIVATE KEY-----\nabcdef\n-----END PRIVATE KEY----- end',
      safeField: 'visible-value',
    });

    expect(lines).toHaveLength(1);
    const raw = lines[0] ?? '';
    const parsed = JSON.parse(raw) as Record<string, unknown>;

    expect(parsed['authorization']).toBe('[REDACTED]');
    expect(parsed['nested']).toEqual({
      private_key: '[REDACTED]',
      apiKey: '[REDACTED]',
      webhookSecret: '[REDACTED]',
      x_hub_signature_256: '[REDACTED]',
    });
    expect(parsed['inlineGitHubToken']).not.toContain('ghs_1234567890abcdef1234567890');
    expect(parsed['inlineGitHubToken']).not.toContain('github_pat_abc123456789');
    expect(parsed['inlineOpenAiKey']).not.toContain('sk-proj-abcdef1234567890abcdef');
    expect(parsed['inlinePem']).not.toContain('BEGIN PRIVATE KEY');
    expect(parsed['safeField']).toBe('visible-value');
  });

  it('handles circular object references safely during redaction', () => {
    const circular: Record<string, unknown> = { ok: 'yes', token: 'ghp_1234567890abcdef' };
    circular['self'] = circular;

    const redacted = redactSensitiveData(circular) as Record<string, unknown>;
    expect(redacted['ok']).toBe('yes');
    expect(redacted['token']).toBe('[REDACTED]');
    expect(redacted['self']).toBe('[Circular]');
  });
});
