import { readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { LearningResourceCatalogueFileSchema } from '../src/schemas/learning-resource.schema.js';

export type CatalogueLinkStatus = 'ok' | 'broken';

export interface CatalogueResourceCheckResult {
  readonly id: string;
  readonly url: string;
  readonly status: CatalogueLinkStatus;
  readonly httpStatus?: number | undefined;
  readonly methodUsed?: 'HEAD' | 'GET' | undefined;
  readonly stale: boolean;
  readonly lastReviewed: string;
  readonly error?: string | undefined;
}

export interface CatalogueValidationReport {
  readonly catalogueVersion: string;
  readonly totalResources: number;
  readonly okCount: number;
  readonly brokenCount: number;
  readonly staleCount: number;
  readonly valid: boolean;
  readonly results: readonly CatalogueResourceCheckResult[];
}

export interface ValidateCatalogueLinksOptions {
  readonly cataloguePath?: string | undefined;
  readonly fetchFn?: typeof fetch | undefined;
  readonly timeoutMs?: number | undefined;
  readonly maxAgeDays?: number | undefined;
  readonly now?: (() => Date) | undefined;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_AGE_DAYS = 180;
const MS_PER_DAY = 86_400_000;

function isStaleDate(lastReviewed: string, nowMs: number, maxAgeDays: number): boolean {
  const reviewedMs = Date.parse(lastReviewed);
  if (!Number.isFinite(reviewedMs)) {
    return true;
  }
  return nowMs - reviewedMs > maxAgeDays * MS_PER_DAY;
}

function isHttpsUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * Validates all curated learning catalogue entries for HTTPS enforcement, link liveness
 * (HEAD with GET fallback on 405/501), and `lastReviewed` freshness.
 */
export async function validateCatalogueLinks(
  options: ValidateCatalogueLinksOptions = {},
): Promise<CatalogueValidationReport> {
  const cataloguePath =
    options.cataloguePath ??
    path.resolve(process.cwd(), 'resources/learning-catalogue/catalogue.json');
  const fetchFn = options.fetchFn ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxAgeDays = options.maxAgeDays ?? DEFAULT_MAX_AGE_DAYS;
  const nowDate = (options.now ?? (() => new Date()))();
  const nowMs = nowDate.getTime();

  const rawJson = JSON.parse(readFileSync(cataloguePath, 'utf8')) as unknown;
  const catalogue = LearningResourceCatalogueFileSchema.parse(rawJson);

  const results: CatalogueResourceCheckResult[] = [];
  for (const resource of catalogue.resources) {
    const stale = isStaleDate(resource.lastReviewed, nowMs, maxAgeDays);

    if (!isHttpsUrl(resource.url)) {
      results.push({
        id: resource.id,
        url: resource.url,
        status: 'broken',
        stale,
        lastReviewed: resource.lastReviewed,
        error: 'URL must use https://',
      });
      continue;
    }

    let methodUsed: 'HEAD' | 'GET' = 'HEAD';
    try {
      let response = await fetchFn(resource.url, {
        method: 'HEAD',
        redirect: 'follow',
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (response.status === 405 || response.status === 501) {
        methodUsed = 'GET';
        response = await fetchFn(resource.url, {
          method: 'GET',
          redirect: 'follow',
          signal: AbortSignal.timeout(timeoutMs),
        });
      }

      const isOk = response.status >= 200 && response.status < 400;
      results.push({
        id: resource.id,
        url: resource.url,
        status: isOk ? 'ok' : 'broken',
        httpStatus: response.status,
        methodUsed,
        stale,
        lastReviewed: resource.lastReviewed,
        ...(isOk ? {} : { error: `Unexpected HTTP status ${String(response.status)}` }),
      });
    } catch (error) {
      results.push({
        id: resource.id,
        url: resource.url,
        status: 'broken',
        methodUsed,
        stale,
        lastReviewed: resource.lastReviewed,
        error: error instanceof Error ? error.message : 'Network error',
      });
    }
  }

  const okCount = results.filter((r) => r.status === 'ok').length;
  const brokenCount = results.filter((r) => r.status === 'broken').length;
  const staleCount = results.filter((r) => r.stale).length;

  return {
    catalogueVersion: catalogue.catalogue_version,
    totalResources: results.length,
    okCount,
    brokenCount,
    staleCount,
    valid: brokenCount === 0,
    results,
  };
}

const isCliEntrypoint =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isCliEntrypoint) {
  validateCatalogueLinks()
    .then((report) => {
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      if (!report.valid) {
        process.stderr.write(
          `Learning catalogue validation failed (${String(report.brokenCount)} broken).\n`,
        );
        process.exit(1);
      }
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `Learning catalogue validation error: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exit(1);
    });
}
