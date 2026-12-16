import { GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { describe, expect, it, vi } from 'vitest';
import { SecretsManagerWebhookSecretProvider } from '../../../../src/adapters/secrets/secrets-manager-webhook-secret.provider.js';

describe('SecretsManagerWebhookSecretProvider', () => {
  it('loads plain string secret and caches it within TTL', async () => {
    const send = vi.fn().mockResolvedValue({ SecretString: 'plain-webhook-secret' });
    let now = 1000;
    const provider = new SecretsManagerWebhookSecretProvider({
      client: { send },
      secretArn: 'arn:aws:secretsmanager:us-east-1:123:secret:webhook',
      cacheTtlMs: 60_000,
      now: () => now,
    });

    expect(await provider.getWebhookSecret()).toBe('plain-webhook-secret');
    now = 30_000;
    expect(await provider.getWebhookSecret()).toBe('plain-webhook-secret');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[0]).toBeInstanceOf(GetSecretValueCommand);

    now = 62_000;
    expect(await provider.getWebhookSecret()).toBe('plain-webhook-secret');
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('extracts webhookSecret from JSON secrets and rejects empty secret strings', async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({ SecretString: JSON.stringify({ webhookSecret: 'json-secret' }) })
      .mockResolvedValueOnce({ SecretString: '' });

    const provider = new SecretsManagerWebhookSecretProvider({
      client: { send },
      secretArn: 'arn:aws:secretsmanager:us-east-1:123:secret:webhook',
      cacheTtlMs: 0,
    });

    expect(await provider.getWebhookSecret()).toBe('json-secret');
    await expect(provider.getWebhookSecret()).rejects.toThrow(/empty/i);
  });
});
