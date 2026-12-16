import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CuratedLearningResourceCatalogue } from '../../../../src/adapters/resources/curated-learning-resource.catalogue.js';
import {
  DEFAULT_LEARNING_CATALOGUE,
  LEARNING_CATALOGUE_VERSION,
} from '../../../../src/adapters/resources/default-catalogue.js';
import { BUILTIN_RULES } from '../../../../src/adapters/scanner/builtin-rules.js';
import type { CandidateFinding } from '../../../../src/domain/finding/types.js';
import {
  LearningResourceCatalogueFileSchema,
  LearningResourceSchema,
} from '../../../../src/schemas/learning-resource.schema.js';

function makeCandidate(overrides: Partial<CandidateFinding> = {}): CandidateFinding {
  return {
    schema_version: '1.0',
    finding_id: 'aaaaaaaaaaaaaaaaaaaaaaaa',
    category: 'security',
    severity: 'high',
    confidence: 0.92,
    title: 'Sample finding',
    path: 'src/app.ts',
    line_start: 10,
    line_end: 10,
    side: 'RIGHT',
    evidence: 'const q = `SELECT * FROM t WHERE id = ${id}`;',
    problem: 'String interpolation in SQL.',
    impact: 'Query manipulation.',
    recommendation: 'Use parameterized query.',
    code_example: null,
    cwe_id: null,
    owasp_reference: null,
    resource_ids: [],
    source: ['ai'],
    requires_human_confirmation: true,
    ...overrides,
  };
}

describe('CuratedLearningResourceCatalogue', () => {
  it('matches resources/learning-catalogue/catalogue.json verbatim and covers every built-in rule resource ID', () => {
    const cataloguePath = path.resolve(
      process.cwd(),
      'resources/learning-catalogue/catalogue.json',
    );
    const rawFile = JSON.parse(readFileSync(cataloguePath, 'utf8')) as unknown;
    const parsedFile = LearningResourceCatalogueFileSchema.parse(rawFile);

    expect(parsedFile.catalogue_version).toBe(LEARNING_CATALOGUE_VERSION);
    expect(parsedFile).toEqual(DEFAULT_LEARNING_CATALOGUE);

    const curatedIds = new Set(parsedFile.resources.map((r) => r.id));
    for (const rule of BUILTIN_RULES) {
      for (const id of rule.resourceIds) {
        expect(curatedIds.has(id)).toBe(true);
      }
    }
  });

  it('rejects resources with non-HTTPS URLs or untrusted hosts', () => {
    const nonHttps = LearningResourceSchema.safeParse({
      id: 'evil-http-resource',
      title: 'Evil HTTP',
      categories: ['security'],
      languages: [],
      cweIds: [],
      owaspReferences: [],
      whyRelevant: 'Test',
      url: 'http://cheatsheetseries.owasp.org/cheatsheets/SQL_Injection_Prevention_Cheat_Sheet.html',
      lastReviewed: '2026-12-16',
      catalogueVersion: '1.0.0',
    });
    expect(nonHttps.success).toBe(false);

    const untrustedHost = LearningResourceSchema.safeParse({
      id: 'phishing-link',
      title: 'Evil host',
      categories: ['security'],
      languages: [],
      cweIds: [],
      owaspReferences: [],
      whyRelevant: 'Test',
      url: 'https://evil-phishing.example.com/guide',
      lastReviewed: '2026-12-16',
      catalogueVersion: '1.0.0',
    });
    expect(untrustedHost.success).toBe(false);

    expect(
      () =>
        new CuratedLearningResourceCatalogue({
          catalogueVersion: '1.0.0',
          resources: [
            {
              id: 'bad-url',
              title: 'Bad',
              categories: ['security'],
              languages: [],
              cweIds: [],
              owaspReferences: [],
              whyRelevant: 'Bad',
              url: 'https://untrusted.example.org/docs',
              lastReviewed: '2026-12-16',
              catalogueVersion: '1.0.0',
            },
          ],
        }),
    ).toThrow();
  });

  it('matches by explicit resource IDs, CWE, OWASP, and category+language while stripping hallucinated IDs', async () => {
    const catalogue = new CuratedLearningResourceCatalogue();
    expect(catalogue.catalogueVersion).toBe(LEARNING_CATALOGUE_VERSION);

    const explicitAndHallucinated = await catalogue.findForFinding({
      finding: makeCandidate({
        resource_ids: ['not-a-real-resource-id', 'sql-injection-prevention'],
        cwe_id: 'CWE-89',
      }),
      language: 'typescript',
      maxResources: 2,
    });
    expect(explicitAndHallucinated.length).toBeGreaterThanOrEqual(1);
    expect(explicitAndHallucinated[0]?.id).toBe('sql-injection-prevention');
    expect(explicitAndHallucinated.map((r) => r.id)).not.toContain('not-a-real-resource-id');

    const byCweOnly = await catalogue.findForFinding({
      finding: makeCandidate({
        cwe_id: 'CWE-502',
        resource_ids: [],
      }),
      language: 'python',
    });
    expect(byCweOnly[0]?.id).toBe('deserialization-cheat-sheet');

    const byOwasp = await catalogue.findForFinding({
      finding: makeCandidate({
        category: 'security',
        owasp_reference: 'A07:2021',
        cwe_id: null,
        resource_ids: [],
      }),
      maxResources: 1,
    });
    expect(byOwasp).toHaveLength(1);
    expect(byOwasp[0]?.owaspReferences).toContain('A07:2021');

    const byLanguageAndCategory = await catalogue.findForFinding({
      finding: makeCandidate({
        category: 'maintainability',
        cwe_id: null,
        owasp_reference: null,
        resource_ids: [],
      }),
      language: 'typescript',
      maxResources: 2,
    });
    expect(byLanguageAndCategory.some((r) => r.id === 'typescript-type-safety')).toBe(true);
  });
});
