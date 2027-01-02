import { describe, expect, it } from 'vitest';
import {
  type EnvironmentConfig,
  getEnvironmentConfig,
  validateEnvironmentConfig,
} from '../../../infra/config/environment.js';

describe('infra environment configuration', () => {
  it('provides distinct validated defaults for development, staging, and production', () => {
    const dev = getEnvironmentConfig('development');
    const staging = getEnvironmentConfig('staging');
    const prod = getEnvironmentConfig('production');

    expect(dev.envName).toBe('development');
    expect(dev.removalPolicy).toBe('destroy');
    expect(dev.pointInTimeRecovery).toBe(false);
    expect(dev.enableArtifactsBucket).toBe(false);
    expect(dev.sqsVisibilityTimeoutSeconds).toBeGreaterThanOrEqual(
      dev.workerLambdaTimeoutSeconds * 6,
    );

    expect(staging.envName).toBe('staging');
    expect(staging.removalPolicy).toBe('retain');
    expect(staging.pointInTimeRecovery).toBe(true);
    expect(staging.enableArtifactsBucket).toBe(false);
    expect(staging.sqsVisibilityTimeoutSeconds).toBeGreaterThanOrEqual(
      staging.workerLambdaTimeoutSeconds * 6,
    );

    expect(prod.envName).toBe('production');
    expect(prod.removalPolicy).toBe('retain');
    expect(prod.pointInTimeRecovery).toBe(true);
    expect(prod.enableArtifactsBucket).toBe(false);
    expect(prod.workerMaxConcurrency).toBeGreaterThanOrEqual(staging.workerMaxConcurrency);
    expect(prod.sqsVisibilityTimeoutSeconds).toBeGreaterThanOrEqual(
      prod.workerLambdaTimeoutSeconds * 6,
    );
  });

  it('defaults to development when envName is omitted', () => {
    expect(getEnvironmentConfig().envName).toBe('development');
  });

  it('rejects unknown environment names', () => {
    expect(() => getEnvironmentConfig('qa')).toThrow();
  });

  it('rejects SQS visibility timeout smaller than 6x worker Lambda timeout', () => {
    const base = getEnvironmentConfig('development');
    const invalid: EnvironmentConfig = {
      ...base,
      workerLambdaTimeoutSeconds: 120,
      sqsVisibilityTimeoutSeconds: 300,
    };

    expect(() => validateEnvironmentConfig(invalid)).toThrow(/visibility timeout/i);
  });

  it('rejects workerMaxConcurrency below AWS SQS ESM minimum of 2', () => {
    const base = getEnvironmentConfig('development');
    const invalid: EnvironmentConfig = {
      ...base,
      workerMaxConcurrency: 1,
    };

    expect(() => validateEnvironmentConfig(invalid)).toThrow();
  });

  it('rejects empty AWS region', () => {
    const base = getEnvironmentConfig('development');
    const invalid: EnvironmentConfig = {
      ...base,
      awsRegion: '   ',
    };

    expect(() => validateEnvironmentConfig(invalid)).toThrow();
  });
});
