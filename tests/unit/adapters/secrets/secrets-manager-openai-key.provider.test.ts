import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { describe, expect, it, vi } from 'vitest';
import { SecretsManagerOpenAiApiKeyProvider } from '../../../../src/adapters/secrets/secrets-manager-openai-key.provider.js';

describe('SecretsManagerOpenAiApiKeyProvider', () => {
  it('loads a plain string OpenAI API key and caches within TTL', async () => {
    const send = vi.fn().mockResolvedValue({ SecretString: '  sk-test-1234567890abcdef  ' });
    let now = 5_000;
    const provider = new SecretsManagerOpenAiApiKeyProvider({
      client: { send },
      secretArn: 'arn:aws:secretsmanager:us-east-1:123:secret:openai-key',
      cacheTtlMs: 60_000,
      now: () => now,
    });

    expect(await provider.getApiKey()).toBe('sk-test-1234567890abcdef');
    now = 30_000;
    expect(await provider.getApiKey()).toBe('sk-test-1234567890abcdef');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(GetSecretValueCommand);

    now = 66_000;
    expect(await provider.getApiKey()).toBe('sk-test-1234567890abcdef');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('supports JSON secrets with apiKey, openAiApiKey, or OPENAI_API_KEY fields', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ SecretString: JSON.stringify({ apiKey: 'sk-key-one' }) })
      .mockResolvedValueOnce({ SecretString: JSON.stringify({ openAiApiKey: 'sk-key-two' }) })
      .mockResolvedValueOnce({ SecretString: JSON.stringify({ OPENAI_API_KEY: 'sk-key-three' }) });

    const provider = new SecretsManagerOpenAiApiKeyProvider({
      client: { send },
      secretArn: 'arn:aws:secretsmanager:us-east-1:123:secret:openai-key',
      cacheTtlMs: 0,
    });

    expect(await provider.getApiKey()).toBe('sk-key-one');
    expect(await provider.getApiKey()).toBe('sk-key-two');
    expect(await provider.getApiKey()).toBe('sk-key-three');
  });

  it('rejects empty or malformed secret values without leaking secrets', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ SecretString: '' })
      .mockResolvedValueOnce({ SecretString: '{invalid-json-secret-value' })
      .mockResolvedValueOnce({ SecretString: JSON.stringify({ wrongField: 'sk-secret' }) });

    const provider = new SecretsManagerOpenAiApiKeyProvider({
      client: { send },
      secretArn: 'arn:aws:secretsmanager:us-east-1:123:secret:openai-key',
      cacheTtlMs: 0,
    });

    await expect(provider.getApiKey()).rejects.toThrow(/empty/i);
    await expect(provider.getApiKey()).rejects.not.toThrow(/invalid-json-secret-value/);
    await expect(provider.getApiKey()).rejects.not.toThrow(/sk-secret/);
  });
});
