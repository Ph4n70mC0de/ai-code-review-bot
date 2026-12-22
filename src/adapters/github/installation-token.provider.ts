import { createAppAuth } from '@octokit/auth-app';
import type {
  GitHubAppCredentials,
  GitHubAppCredentialsProvider,
} from '../secrets/secrets-manager-github-app-credentials.provider.js';

export interface InstallationTokenProvider {
  getToken(installationId: number): Promise<string>;
  invalidate?(installationId: number): void;
}

export interface MintedInstallationToken {
  readonly token: string;
  readonly expiresAt: string;
}

export type MintInstallationTokenFn = (
  input: GitHubAppCredentials & { readonly installationId: number },
) => Promise<MintedInstallationToken>;

export interface CachedOctokitInstallationTokenProviderOptions {
  readonly credentialsProvider: GitHubAppCredentialsProvider;
  readonly mintInstallationToken?: MintInstallationTokenFn | undefined;
  readonly refreshBufferMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

interface CachedEntry {
  readonly token: string;
  readonly expiresAtMs: number;
}

const DEFAULT_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const FALLBACK_TOKEN_TTL_MS = 45 * 60 * 1000;

async function defaultMintToken(
  input: GitHubAppCredentials & { readonly installationId: number },
  nowMs: number = Date.now(),
): Promise<MintedInstallationToken> {
  const auth = createAppAuth({
    appId: input.appId,
    privateKey: input.privateKey,
  });

  const result = await auth({
    type: 'installation',
    installationId: input.installationId,
  });

  const expiresAt =
    'expiresAt' in result && typeof result.expiresAt === 'string'
      ? result.expiresAt
      : new Date(nowMs + FALLBACK_TOKEN_TTL_MS).toISOString();

  return {
    token: result.token,
    expiresAt,
  };
}

/**
 * Mints and caches GitHub App installation access tokens strictly partitioned by installationId.
 */
export class CachedOctokitInstallationTokenProvider implements InstallationTokenProvider {
  private readonly credentialsProvider: GitHubAppCredentialsProvider;
  private readonly mintToken: MintInstallationTokenFn;
  private readonly refreshBufferMs: number;
  private readonly now: () => number;
  private readonly cache = new Map<number, CachedEntry>();

  constructor(options: CachedOctokitInstallationTokenProviderOptions) {
    this.credentialsProvider = options.credentialsProvider;
    this.mintToken =
      options.mintInstallationToken ?? ((input) => defaultMintToken(input, this.now()));
    this.refreshBufferMs = options.refreshBufferMs ?? DEFAULT_REFRESH_BUFFER_MS;
    this.now = options.now ?? (() => Date.now());
  }

  async getToken(installationId: number): Promise<string> {
    if (!Number.isInteger(installationId) || installationId <= 0) {
      throw new Error('installationId must be a positive integer');
    }

    const currentMs = this.now();
    const existing = this.cache.get(installationId);
    if (existing && currentMs + this.refreshBufferMs < existing.expiresAtMs) {
      return existing.token;
    }

    const credentials = await this.credentialsProvider.getCredentials();
    const minted = await this.mintToken({
      ...credentials,
      installationId,
    });

    const parsedExpiry = Date.parse(minted.expiresAt);
    const expiresAtMs = Number.isFinite(parsedExpiry)
      ? parsedExpiry
      : currentMs + FALLBACK_TOKEN_TTL_MS;

    this.cache.set(installationId, {
      token: minted.token,
      expiresAtMs,
    });

    return minted.token;
  }

  invalidate(installationId: number): void {
    this.cache.delete(installationId);
  }
}
