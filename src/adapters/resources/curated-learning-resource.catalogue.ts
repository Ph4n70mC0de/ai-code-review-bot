import type {
  LearningResourceCatalogue,
  ResourceMatchInput,
} from '../../application/review-orchestrator/resource-catalogue.port.js';
import {
  type LearningResource,
  LearningResourceSchema,
} from '../../schemas/learning-resource.schema.js';
import type { SupportedLanguage } from '../../shared/config.js';
import { DEFAULT_LEARNING_CATALOGUE } from './default-catalogue.js';

const DEFAULT_MAX_RESOURCES = 2;

export interface CuratedLearningResourceCatalogueOptions {
  readonly catalogueVersion?: string | undefined;
  readonly resources?: readonly unknown[] | undefined;
}

function isLanguageCompatible(
  resource: LearningResource,
  language: SupportedLanguage | undefined,
): boolean {
  if (language === undefined || resource.languages.length === 0) {
    return true;
  }
  return resource.languages.includes(language);
}

function sortLanguagePreferred(
  resources: readonly LearningResource[],
  language: SupportedLanguage | undefined,
): LearningResource[] {
  return [...resources].sort((a, b) => {
    const aExactLang = language !== undefined && a.languages.includes(language) ? 1 : 0;
    const bExactLang = language !== undefined && b.languages.includes(language) ? 1 : 0;
    return bExactLang - aExactLang;
  });
}

/**
 * Curated, allowlist-validated learning resource catalogue resolving explicit resource IDs,
 * CWE identifiers, OWASP categories, and language/category fallbacks without inventing URLs.
 */
export class CuratedLearningResourceCatalogue implements LearningResourceCatalogue {
  readonly catalogueVersion: string;
  private readonly resources: readonly LearningResource[];
  private readonly byId: ReadonlyMap<string, LearningResource>;

  constructor(options: CuratedLearningResourceCatalogueOptions = {}) {
    this.catalogueVersion =
      options.catalogueVersion ?? DEFAULT_LEARNING_CATALOGUE.catalogue_version;

    const rawResources = options.resources ?? DEFAULT_LEARNING_CATALOGUE.resources;
    const validated: LearningResource[] = [];
    const byId = new Map<string, LearningResource>();

    for (const raw of rawResources) {
      const parsed = LearningResourceSchema.parse(raw);
      if (byId.has(parsed.id)) {
        throw new Error(`Duplicate learning resource ID: ${parsed.id}`);
      }
      byId.set(parsed.id, parsed);
      validated.push(parsed);
    }

    this.resources = Object.freeze(validated);
    this.byId = byId;
  }

  readonly findForFinding = (input: ResourceMatchInput): Promise<readonly LearningResource[]> => {
    const maxResources = Math.max(1, input.maxResources ?? DEFAULT_MAX_RESOURCES);
    const matches: LearningResource[] = [];
    const seenIds = new Set<string>();

    const appendIfNew = (resource: LearningResource): void => {
      if (seenIds.has(resource.id) || matches.length >= maxResources) {
        return;
      }
      seenIds.add(resource.id);
      matches.push(resource);
    };

    // 1. Explicit allowlisted resource IDs only (hallucinated IDs are silently ignored).
    for (const resourceId of input.finding.resource_ids) {
      const resource = this.byId.get(resourceId);
      if (resource && isLanguageCompatible(resource, input.language)) {
        appendIfNew(resource);
      }
    }

    // 2. Exact CWE match.
    if (matches.length < maxResources && input.finding.cwe_id !== null) {
      const cweMatches = sortLanguagePreferred(
        this.resources.filter(
          (r) =>
            r.cweIds.includes(input.finding.cwe_id ?? '') &&
            isLanguageCompatible(r, input.language),
        ),
        input.language,
      );
      for (const resource of cweMatches) {
        appendIfNew(resource);
      }
    }

    // 3. OWASP reference fallback only when no specific resource ID or CWE match was found.
    if (
      matches.length === 0 &&
      input.finding.category === 'security' &&
      input.finding.owasp_reference !== null
    ) {
      const owaspMatches = sortLanguagePreferred(
        this.resources.filter(
          (r) =>
            r.owaspReferences.includes(input.finding.owasp_reference ?? '') &&
            isLanguageCompatible(r, input.language),
        ),
        input.language,
      );
      for (const resource of owaspMatches) {
        appendIfNew(resource);
      }
    }

    // 4. Category + language fallback only when no stronger match was found.
    if (matches.length === 0) {
      const categoryMatches = sortLanguagePreferred(
        this.resources.filter(
          (r) =>
            r.categories.includes(input.finding.category) &&
            isLanguageCompatible(r, input.language),
        ),
        input.language,
      );
      for (const resource of categoryMatches) {
        appendIfNew(resource);
      }
    }

    return Promise.resolve(matches);
  };
}
