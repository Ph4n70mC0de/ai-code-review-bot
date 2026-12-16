import { describe, expect, it } from 'vitest';
import { loadBaseConfig } from '../../../src/shared/config.js';

describe('shared base runtime configuration', () => {
  it('loads safe non-secret defaults when environment variables are omitted', () => {
    const config = loadBaseConfig({});

    expect(config).toEqual({
      appEnv: 'development',
      awsRegion: 'us-east-1',
      logLevel: 'info',
      reviewProfileVersion: '1.0.0',
      supportedLanguages: ['typescript', 'javascript', 'python'],
      openaiModel: undefined,
    });
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.supportedLanguages)).toBe(true);
  });

  it('parses valid environment overrides', () => {
    const config = loadBaseConfig({
      APP_ENV: 'staging',
      AWS_REGION: 'us-west-2',
      LOG_LEVEL: 'debug',
      REVIEW_PROFILE_VERSION: '1.2.0',
      OPENAI_MODEL: 'gpt-4.1-mini',
    });

    expect(config).toEqual({
      appEnv: 'staging',
      awsRegion: 'us-west-2',
      logLevel: 'debug',
      reviewProfileVersion: '1.2.0',
      supportedLanguages: ['typescript', 'javascript', 'python'],
      openaiModel: 'gpt-4.1-mini',
    });
  });

  it('treats empty OPENAI_MODEL as undefined', () => {
    const config = loadBaseConfig({ OPENAI_MODEL: '   ' });
    expect(config.openaiModel).toBeUndefined();
  });

  it('rejects invalid APP_ENV or LOG_LEVEL values', () => {
    expect(() => loadBaseConfig({ APP_ENV: 'invalid-env' })).toThrow();
    expect(() => loadBaseConfig({ LOG_LEVEL: 'verbose' })).toThrow();
    expect(() => loadBaseConfig({ AWS_REGION: '  ' })).toThrow();
  });
});
