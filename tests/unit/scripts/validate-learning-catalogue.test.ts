import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { validateCatalogueLinks } from '../../../scripts/validate-learning-catalogue.js';

const tempDirs: string[] = [];

function writeTempCatalogue(resources: unknown[]): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'catalogue-val-'));
  tempDirs.push(dir);
  const filePath = path.join(dir, 'catalogue.json');
  writeFileSync(
    filePath,
    JSON.stringify({
      catalogue_version: '1.0.0',
      last_reviewed: '2026-12-16',
      resources,
    }),
    'utf8',
  );
  return filePath;
}

function makeResource(overrides: Record<string, unknown> = {}) {
  return {
    id: 'res-1',
    title: 'Sample Resource',
    categories: ['security'],
    languages: [],
    cweIds: ['CWE-89'],
    owaspReferences: ['A03:2021'],
    whyRelevant: 'Helpful guidance.',
    url: 'https://cheatsheetseries.owasp.org/guide',
    lastReviewed: '2026-12-16',
    catalogueVersion: '1.0.0',
    ...overrides,
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function toUrlString(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') {
    return input;
  }
  return input instanceof URL ? input.href : input.url;
}

describe('validateCatalogueLinks', () => {
  it('passes healthy HTTPS links and falls back from HEAD 405 to GET', async () => {
    const filePath = writeTempCatalogue([
      makeResource({ id: 'ok-head', url: 'https://cheatsheetseries.owasp.org/head' }),
      makeResource({ id: 'ok-get-fallback', url: 'https://cheatsheetseries.owasp.org/fallback' }),
    ]);

    const fetchFn = vi.fn<typeof fetch>().mockImplementation((input, init) => {
      const url = toUrlString(input);
      if (url.endsWith('/fallback') && init?.method === 'HEAD') {
        return Promise.resolve(new Response(null, { status: 405 }));
      }
      return Promise.resolve(new Response(null, { status: 200 }));
    });

    const report = await validateCatalogueLinks({
      cataloguePath: filePath,
      fetchFn,
      now: () => new Date('2027-01-02T00:00:00.000Z'),
    });

    expect(report.valid).toBe(true);
    expect(report.okCount).toBe(2);
    expect(report.brokenCount).toBe(0);
    expect(report.staleCount).toBe(0);
    expect(report.results[1]?.methodUsed).toBe('GET');
  });

  it('flags broken 404 links, network errors, stale lastReviewed dates, and non-HTTPS URLs', async () => {
    const filePath = writeTempCatalogue([
      makeResource({
        id: 'missing',
        url: 'https://cheatsheetseries.owasp.org/404',
        lastReviewed: '2026-01-01',
      }),
      makeResource({
        id: 'network-err',
        url: 'https://cheatsheetseries.owasp.org/timeout',
      }),
    ]);

    const fetchFn = vi.fn<typeof fetch>().mockImplementation((input) => {
      const url = toUrlString(input);
      if (url.endsWith('/404')) {
        return Promise.resolve(new Response(null, { status: 404 }));
      }
      return Promise.reject(new Error('ETIMEDOUT'));
    });

    const report = await validateCatalogueLinks({
      cataloguePath: filePath,
      fetchFn,
      maxAgeDays: 180,
      now: () => new Date('2027-01-02T00:00:00.000Z'),
    });

    expect(report.valid).toBe(false);
    expect(report.brokenCount).toBe(2);
    expect(report.staleCount).toBe(1);
    expect(report.results[0]).toMatchObject({
      id: 'missing',
      status: 'broken',
      httpStatus: 404,
      stale: true,
    });
    expect(report.results[1]).toMatchObject({
      id: 'network-err',
      status: 'broken',
      error: 'ETIMEDOUT',
    });
  });

  it('rejects non-HTTPS URLs during catalogue schema validation', async () => {
    const filePath = writeTempCatalogue([
      makeResource({
        id: 'insecure',
        url: 'http://cheatsheetseries.owasp.org/insecure',
      }),
    ]);

    await expect(
      validateCatalogueLinks({
        cataloguePath: filePath,
        fetchFn: vi.fn<typeof fetch>(),
      }),
    ).rejects.toThrow(/HTTPS/i);
  });
});
