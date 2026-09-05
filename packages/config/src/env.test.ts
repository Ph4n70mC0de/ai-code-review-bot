import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from './env.js';

describe('loadConfig', () => {
  it('applies defaults to an empty environment', () => {
    const config = loadConfig({});
    expect(config).toEqual({
      nodeEnv: 'development',
      logLevel: 'info',
      logPretty: false,
      port: 8080,
    });
  });

  it('accepts a fully populated environment', () => {
    const config = loadConfig({
      NODE_ENV: 'staging',
      LOG_LEVEL: 'debug',
      LOG_PRETTY: 'true',
      PORT: '3000',
      AWS_REGION: 'eu-west-1',
    });
    expect(config.nodeEnv).toBe('staging');
    expect(config.logLevel).toBe('debug');
    expect(config.logPretty).toBe(true);
    expect(config.port).toBe(3000);
    expect(config.awsRegion).toBe('eu-west-1');
  });

  it('parses truthy and falsy boolean forms', () => {
    expect(loadConfig({ LOG_PRETTY: '1' }).logPretty).toBe(true);
    expect(loadConfig({ LOG_PRETTY: 'yes' }).logPretty).toBe(true);
    expect(loadConfig({ LOG_PRETTY: 'false' }).logPretty).toBe(false);
  });

  it('coerces PORT from a string', () => {
    expect(loadConfig({ PORT: '9090' }).port).toBe(9090);
  });

  it('rejects an unknown log level', () => {
    expect(() => loadConfig({ LOG_LEVEL: 'loud' })).toThrow(ConfigError);
  });

  it('rejects a non-numeric PORT', () => {
    expect(() => loadConfig({ PORT: 'http' })).toThrow(ConfigError);
  });

  it('accepts GitHub App credentials when present', () => {
    const config = loadConfig({
      GITHUB_APP_ID: '12345',
      GITHUB_PRIVATE_KEY: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
      GITHUB_WEBHOOK_SECRET: 'a-long-enough-webhook-secret',
    });
    expect(config.githubAppId).toBe('12345');
    expect(config.githubPrivateKey).toMatch(/BEGIN PRIVATE KEY/);
    expect(config.githubWebhookSecret).toBe('a-long-enough-webhook-secret');
  });

  it('rejects a non-numeric GitHub App id', () => {
    expect(() => loadConfig({ GITHUB_APP_ID: 'my-app' })).toThrow(ConfigError);
  });

  it('rejects a too-short webhook secret', () => {
    expect(() => loadConfig({ GITHUB_WEBHOOK_SECRET: 'short' })).toThrow(ConfigError);
  });

  it('reports every invalid variable at once', () => {
    try {
      loadConfig({ LOG_LEVEL: 'loud', PORT: 'http' });
      expect.unreachable('expected ConfigError');
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      const issues = (error as ConfigError).issues;
      expect(issues).toHaveLength(2);
      expect(issues.join(' ')).toMatch(/LOG_LEVEL/);
      expect(issues.join(' ')).toMatch(/PORT/);
    }
  });
});
