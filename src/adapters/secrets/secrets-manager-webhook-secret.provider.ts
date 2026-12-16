import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import type { WebhookSecretProvider } from '../../application/webhook/ports.js';

export interface SecretsManagerClientLike {
  send(command: GetSecretValueCommand): Promise<{ SecretString?: string | undefined }>;
}

export interface SecretsManagerWebhookSecretProviderOptions {
  readonly client: SecretsManagerClientLike;
  readonly secretArn: string;
  readonly cacheTtlMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;

function extractWebhookSecret(secretString: string | undefined): string {
  if (secretString === undefined || secretString.trim().length === 0) {
    throw new Error('GitHub webhook secret value is empty.');
  }

  const trimmed = secretString.trim();
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as { webhookSecret?: unknown };
      if (typeof parsed.webhookSecret === 'string' && parsed.webhookSecret.trim().length > 0) {
        return parsed.webhookSecret.trim();
      }
    } catch {
      // Treat as raw string secret if JSON parsing fails.
    }
  }

  return trimmed;
}

/**
 * Loads and caches the GitHub App webhook secret from AWS Secrets Manager.
 */
export class SecretsManagerWebhookSecretProvider implements WebhookSecretProvider {
  private readonly client: SecretsManagerClientLike;
  private readonly secretArn: string;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;

  private cachedSecret: string | undefined;
  private cacheExpiresAtMs = 0;

  constructor(options: SecretsManagerWebhookSecretProviderOptions) {
    this.client = options.client;
    this.secretArn = options.secretArn;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  async getWebhookSecret(): Promise<string> {
    const currentMs = this.now();
    if (this.cachedSecret !== undefined && currentMs < this.cacheExpiresAtMs) {
      return this.cachedSecret;
    }

    const response = await this.client.send(
      new GetSecretValueCommand({
        SecretId: this.secretArn,
      }),
    );

    const secret = extractWebhookSecret(response.SecretString);
    if (this.cacheTtlMs > 0) {
      this.cachedSecret = secret;
      this.cacheExpiresAtMs = currentMs + this.cacheTtlMs;
    }

    return secret;
  }
}
