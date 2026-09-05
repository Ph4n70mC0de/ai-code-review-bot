import { Writable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createLogger } from './logger.js';

function capture(): { lines: unknown[]; stream: Writable } {
  const lines: unknown[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      lines.push(JSON.parse(chunk.toString()) as unknown);
      callback();
    },
  });
  return { lines, stream };
}

describe('createLogger', () => {
  it('emits JSON with base fields on every line', () => {
    const { lines, stream } = capture();
    const log = createLogger({
      level: 'info',
      base: { service: 'webhook', env: 'test' },
      destination: stream,
    });

    log.info({ event: 'pull_request' }, 'event accepted');

    expect(lines).toHaveLength(1);
    const entry = lines[0] as Record<string, unknown>;
    expect(entry['service']).toBe('webhook');
    expect(entry['env']).toBe('test');
    expect(entry['event']).toBe('pull_request');
    expect(entry['msg']).toBe('event accepted');
  });

  it('filters below the configured level', () => {
    const { lines, stream } = capture();
    const log = createLogger({ level: 'warn', destination: stream });

    log.info({ event: 'pull_request' }, 'should not appear');
    log.warn({ event: 'pull_request' }, 'should appear');

    expect(lines).toHaveLength(1);
  });

  it('redacts credential-like properties', () => {
    const { lines, stream } = capture();
    const log = createLogger({ level: 'info', destination: stream });

    log.info(
      {
        token: 'ghp_supersecretvalue',
        webhookSecret: 'hush',
        nested: { accessToken: 'token-value' },
      },
      'context line',
    );

    const entry = lines[0] as Record<string, unknown>;
    expect(entry['token']).toBe('[REDACTED]');
    expect(entry['webhookSecret']).toBe('[REDACTED]');
    expect(JSON.stringify(entry)).not.toContain('ghp_supersecretvalue');
    expect(JSON.stringify(entry)).not.toContain('token-value');
  });
});
