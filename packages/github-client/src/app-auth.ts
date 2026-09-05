import { createSign, createVerify } from 'node:crypto';
import { AppAuthError } from './errors.js';

export interface AppCredentials {
  /** The GitHub App's numeric id, as shown on the app settings page. */
  appId: string;
  /** PEM-encoded private key downloaded from the GitHub App settings page. */
  privateKey: string;
}

/**
 * JWT lifetime. GitHub rejects App JWTs that live longer than 10 minutes; we
 * sign 9-minute tokens and backdate the iat claim by 60 seconds so modest
 * clock skew between the worker and GitHub cannot invalidate a fresh token.
 */
const CLOCK_SKEW_SECONDS = 60;
const JWT_TTL_SECONDS = 540;

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString('base64url');
}

/**
 * Creates a GitHub App JWT (RS256) used only to mint installation access
 * tokens. Never logged, never persisted, and never sent anywhere except the
 * access_tokens endpoint.
 */
export function createAppJwt(credentials: AppCredentials, now: number = Date.now()): string {
  const iat = Math.floor(now / 1000) - CLOCK_SKEW_SECONDS;
  const header = { alg: 'RS256', typ: 'JWT' };
  const payload = { iat, exp: iat + JWT_TTL_SECONDS + CLOCK_SKEW_SECONDS, iss: credentials.appId };

  const signingInput = `${base64url(JSON.stringify(header))}.${base64url(JSON.stringify(payload))}`;

  let signature: Buffer;
  try {
    const signer = createSign('RSA-SHA256');
    signer.update(signingInput);
    signature = signer.sign(credentials.privateKey);
  } catch (error) {
    throw new AppAuthError(
      `failed to sign App JWT — check that the private key is a valid PEM (PKCS#8): ${(error as Error).message}`,
    );
  }

  return `${signingInput}.${base64url(signature)}`;
}

/** Verifies a JWT produced by createAppJwt. Used by tests; exported for security review tooling. */
export function verifyAppJwt(
  token: string,
  publicKey: string,
): { iss: string; iat: number; exp: number } {
  const [headerPart, payloadPart, signaturePart] = token.split('.');
  if (headerPart === undefined || payloadPart === undefined || signaturePart === undefined) {
    throw new AppAuthError('malformed JWT');
  }

  const verifier = createVerify('RSA-SHA256');
  verifier.update(`${headerPart}.${payloadPart}`);
  const valid = verifier.verify(publicKey, Buffer.from(signaturePart, 'base64url'));
  if (!valid) {
    throw new AppAuthError('JWT signature verification failed');
  }

  return JSON.parse(Buffer.from(payloadPart, 'base64url').toString('utf8')) as {
    iss: string;
    iat: number;
    exp: number;
  };
}
