import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { CachedOctokitInstallationTokenProvider } from '../../src/adapters/github/installation-token.provider.js';
import { InstallationFairnessLimiter } from '../../src/domain/policies/operational-controls.js';

function collectTsFiles(dirPath: string): string[] {
  const collected: string[] = [];
  for (const entry of readdirSync(dirPath)) {
    const fullPath = path.join(dirPath, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      collected.push(...collectTsFiles(fullPath));
    } else if (fullPath.endsWith('.ts')) {
      collected.push(fullPath);
    }
  }
  return collected;
}

const LITERAL_SECRET_PATTERNS: readonly RegExp[] = [
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\r\n]+[A-Za-z0-9+/=]{16,}/,
];

describe('Milestone J security hardening audit', () => {
  it('isolates cached GitHub installation tokens and fairness counters strictly per installationId', async () => {
    const mintMock = vi.fn().mockImplementation((input: { installationId: number }) =>
      Promise.resolve({
        token: `ghs_tenant_${String(input.installationId)}_token`,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      }),
    );

    const tokenProvider = new CachedOctokitInstallationTokenProvider({
      credentialsProvider: {
        getCredentials: () => Promise.resolve({ appId: 1, privateKey: 'stub-pem' }),
      },
      mintInstallationToken: mintMock,
    });

    const token100 = await tokenProvider.getToken(100);
    const token200 = await tokenProvider.getToken(200);
    expect(token100).not.toBe(token200);
    expect(token100).toContain('100');
    expect(token200).toContain('200');
    expect(mintMock).toHaveBeenCalledTimes(2);

    const limiter = new InstallationFairnessLimiter({ maxPerWindow: 1 });
    expect(limiter.checkAndRecord(100, 1000).allowed).toBe(true);
    expect(limiter.checkAndRecord(100, 1001).allowed).toBe(false);
    expect(limiter.checkAndRecord(200, 1001).allowed).toBe(true);
  });

  it('verifies zero hardcoded credentials, no APPROVE/REQUEST_CHANGES events, and isolated child_process usage across src/ and infra/', () => {
    const sourceFiles = [
      ...collectTsFiles(path.resolve(process.cwd(), 'src')),
      ...collectTsFiles(path.resolve(process.cwd(), 'infra')),
    ];
    expect(sourceFiles.length).toBeGreaterThan(20);

    for (const filePath of sourceFiles) {
      const relative = path.relative(process.cwd(), filePath).replace(/\\/g, '/');
      const content = readFileSync(filePath, 'utf8');

      for (const pattern of LITERAL_SECRET_PATTERNS) {
        expect(pattern.test(content), `Potential secret literal found in ${relative}`).toBe(false);
      }

      if (relative.startsWith('src/')) {
        expect(content.includes('REQUEST_CHANGES')).toBe(false);
        expect(content.includes("event: 'APPROVE'")).toBe(false);
        expect(content.includes('event: "APPROVE"')).toBe(false);
      }

      if (content.includes('node:child_process')) {
        expect(relative).toBe('src/adapters/scanner/semgrep.adapter.ts');
      }
    }
  });
});
