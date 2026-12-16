import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import type { SecretsManagerClientLike } from './secrets-manager-webhook-secret.provider.js';

export interface GitHubAppCredentials {
  readonly appId: number;
  readonly privateKey: string;
}

export interface GitHubAppCredentialsProvider {
  getCredentials(): Promise<GitHubAppCredentials>;
}

export interface SecretsManagerGitHubAppCredentialsProviderOptions {
  readonly client: SecretsManagerClientLike;
  readonly secretArn: string;
  readonly cacheTtlMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;

function parseGitHubAppCredentials(secretString: string | undefined): GitHubAppCredentials {
  if (!secretString || secretString.trim().length === 0) {
    throw new Error('GitHub App credentials secret is empty.');
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(secretString);
  } catch {
    throw new Error('GitHub App credentials secret must be valid JSON.');
  }

  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('GitHub App credentials secret must be a JSON object.');
  }

  const record = parsed as { appId?: unknown; privateKey?: unknown };
  const appId = Number(record.appId);
  const privateKey = typeof record.privateKey === 'string' ? record.privateKey.trim() : '';

  if (!Number.isInteger(appId) || appId <= 0 || privateKey.length === 0) {
    throw new Error(
      'GitHub App credentials secret requires positive appId and non-empty privateKey.',
    );
  }

  return { appId, privateKey };
}

/**
 * Loads and caches GitHub App ID and PEM private key from AWS Secrets Manager.
 */
export class SecretsManagerGitHubAppCredentialsProvider implements GitHubAppCredentialsProvider {
  private readonly client: SecretsManagerClientLike;
  private readonly secretArn: string;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;

  private cached: GitHubAppCredentials | undefined;
  private cacheExpiresAtMs = 0;

  constructor(options: SecretsManagerGitHubAppCredentialsProviderOptions) {
    this.client = options.client;
    this.secretArn = options.secretArn;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  async getCredentials(): Promise<GitHubAppCredentials> {
    const currentMs = this.now();
    if (this.cached && currentMs < this.cacheExpiresAtMs) {
      return this.cached;
    }

    const response = await this.client.send(
      new GetSecretValueCommand({
        SecretId: this.secretArn,
      }),
    );

    const credentials = parseGitHubAppCredentials(response.SecretString);
    if (this.cacheTtlMs > 0) {
      this.cached = credentials;
      this.cacheExpiresAtMs = currentMs + this.cacheTtlMs;
    }

    return credentials;
  }
}
