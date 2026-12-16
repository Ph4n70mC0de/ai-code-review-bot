import { describe, expect, it, vi } from 'vitest';
import { CachedOctokitInstallationTokenProvider } from '../../../../src/adapters/github/installation-token.provider.js';

describe('CachedOctokitInstallationTokenProvider', () => {
  it('caches tokens per installationId and refreshes within safety buffer before expiry', async () => {
    let nowMs = Date.parse('2026-12-16T00:00:00.000Z');
    const mintToken = vi
      .fn()
      .mockResolvedValueOnce({
        token: 'ghs_inst1_first',
        expiresAt: '2026-12-16T01:00:00.000Z',
      })
      .mockResolvedValueOnce({
        token: 'ghs_inst1_refreshed',
        expiresAt: '2026-12-16T02:00:00.000Z',
      });

    const provider = new CachedOctokitInstallationTokenProvider({
      credentialsProvider: {
        getCredentials: async () => Promise.resolve({ appId: 123, privateKey: 'PEM' }),
      },
      mintInstallationToken: mintToken,
      refreshBufferMs: 5 * 60 * 1000,
      now: () => nowMs,
    });

    expect(await provider.getToken(101)).toBe('ghs_inst1_first');
    nowMs += 30 * 60 * 1000; // 30m elapsed, 30m left -> still cached
    expect(await provider.getToken(101)).toBe('ghs_inst1_first');
    expect(mintToken).toHaveBeenCalledTimes(1);

    nowMs += 26 * 60 * 1000; // 56m elapsed, 4m left (< 5m buffer) -> refresh
    expect(await provider.getToken(101)).toBe('ghs_inst1_refreshed');
    expect(mintToken).toHaveBeenCalledTimes(2);
  });

  it('enforces strict cross-tenant cache isolation by installationId', async () => {
    const mintToken = vi
      .fn()
      .mockImplementation(async ({ installationId }: { installationId: number }) =>
        Promise.resolve({
          token: `ghs_tenant_${String(installationId)}`,
          expiresAt: '2026-12-16T02:00:00.000Z',
        }),
      );

    const provider = new CachedOctokitInstallationTokenProvider({
      credentialsProvider: {
        getCredentials: async () => Promise.resolve({ appId: 123, privateKey: 'PEM' }),
      },
      mintInstallationToken: mintToken,
      now: () => Date.parse('2026-12-16T00:00:00.000Z'),
    });

    const t101 = await provider.getToken(101);
    const t202 = await provider.getToken(202);

    expect(t101).toBe('ghs_tenant_101');
    expect(t202).toBe('ghs_tenant_202');
    expect(t101).not.toBe(t202);
    expect(mintToken).toHaveBeenCalledTimes(2);

    provider.invalidate(101);
    await provider.getToken(202);
    expect(mintToken).toHaveBeenCalledTimes(2);
    await provider.getToken(101);
    expect(mintToken).toHaveBeenCalledTimes(3);
  });
});
