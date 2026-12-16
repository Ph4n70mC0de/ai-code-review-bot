import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import type { SecretsManagerClientLike } from './secrets-manager-webhook-secret.provider.js';

export interface OpenAiApiKeyProvider {
  readonly getApiKey: () => Promise<string>;
}

export interface SecretsManagerOpenAiApiKeyProviderOptions {
  readonly client: SecretsManagerClientLike;
  readonly secretArn: string;
  readonly cacheTtlMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000;

function extractOpenAiApiKey(secretString: string | undefined): string {
  if (secretString === undefined || secretString.trim().length === 0) {
    throw new Error('OpenAI API key secret value is empty.');
  }

  const trimmed = secretString.trim();
  if (!trimmed.startsWith('{')) {
    return trimmed;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error('OpenAI API key JSON secret could not be parsed.');
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('OpenAI API key JSON secret must be an object.');
  }

  const record = parsed as Record<string, unknown>;
  for (const field of ['apiKey', 'openAiApiKey', 'OPENAI_API_KEY'] as const) {
    const candidate = record[field];
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate.trim();
    }
  }

  throw new Error(
    'OpenAI API key JSON secret must define a non-empty apiKey, openAiApiKey, or OPENAI_API_KEY field.',
  );
}

/**
 * Loads and caches the OpenAI API key from AWS Secrets Manager.
 */
export class SecretsManagerOpenAiApiKeyProvider implements OpenAiApiKeyProvider {
  private readonly client: SecretsManagerClientLike;
  private readonly secretArn: string;
  private readonly cacheTtlMs: number;
  private readonly now: () => number;

  private cachedKey: string | undefined;
  private cacheExpiresAtMs = 0;

  constructor(options: SecretsManagerOpenAiApiKeyProviderOptions) {
    this.client = options.client;
    this.secretArn = options.secretArn;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.now = options.now ?? (() => Date.now());
  }

  readonly getApiKey = async (): Promise<string> => {
    const currentMs = this.now();
    if (this.cachedKey !== undefined && currentMs < this.cacheExpiresAtMs) {
      return this.cachedKey;
    }

    const response = await this.client.send(
      new GetSecretValueCommand({
        SecretId: this.secretArn,
      }),
    );

    const apiKey = extractOpenAiApiKey(response.SecretString);
    if (this.cacheTtlMs > 0) {
      this.cachedKey = apiKey;
      this.cacheExpiresAtMs = currentMs + this.cacheTtlMs;
    }

    return apiKey;
  };
}
