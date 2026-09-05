import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createAppJwt, verifyAppJwt } from './app-auth.js';
import { AppAuthError } from './errors.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();

describe('createAppJwt', () => {
  it('produces a verifiable RS256 JWT with correct claims', () => {
    const now = Date.now();
    const token = createAppJwt({ appId: '12345', privateKey: pem }, now);

    const payload = verifyAppJwt(token, publicPem);
    expect(payload.iss).toBe('12345');
    expect(payload.iat).toBe(Math.floor(now / 1000) - 60);
    // 9-minute TTL plus the 60-second iat backdate stays inside GitHub's
    // 10-minute maximum.
    expect(payload.exp - payload.iat).toBe(600);
    expect(payload.exp).toBeLessThanOrEqual(Math.floor(now / 1000) + 600);
  });

  it('rejects an unusable private key with AppAuthError', () => {
    expect(() => createAppJwt({ appId: '12345', privateKey: 'not a key' })).toThrow(AppAuthError);
  });
});
