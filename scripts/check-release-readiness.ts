import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { getEnvironmentConfig } from '../infra/config/environment.js';
import { DEFAULT_LEARNING_CATALOGUE } from '../src/adapters/resources/default-catalogue.js';
import { BUILTIN_RULES } from '../src/adapters/scanner/builtin-rules.js';
import { REVIEW_PROMPT_VERSION, REVIEW_SYSTEM_PROMPT } from '../src/prompts/prompt-versions.js';
import { LearningResourceCatalogueFileSchema } from '../src/schemas/learning-resource.schema.js';

interface ReadinessCheckResult {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

const LITERAL_SECRET_PATTERNS: readonly RegExp[] = [
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}\b/,
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\r\n]+[A-Za-z0-9+/=]{16,}/,
];

function collectFilesByExtension(dirPath: string, extensions: readonly string[]): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dirPath)) {
    const fullPath = path.join(dirPath, entry);
    const stat = statSync(fullPath);
    if (stat.isDirectory()) {
      results.push(...collectFilesByExtension(fullPath, extensions));
    } else if (extensions.some((ext) => fullPath.endsWith(ext))) {
      results.push(fullPath);
    }
  }
  return results;
}

function runReleaseReadinessChecks(): ReadinessCheckResult[] {
  const checks: ReadinessCheckResult[] = [];
  const rootDir = process.cwd();

  // 1. Prompt parity
  const promptMd = readFileSync(path.join(rootDir, 'src/prompts/review-system.prompt.md'), 'utf8')
    .replace(/\r\n/g, '\n')
    .trim();
  checks.push({
    name: 'prompt_parity',
    passed: promptMd === REVIEW_SYSTEM_PROMPT,
    detail: `Prompt version ${REVIEW_PROMPT_VERSION} matches review-system.prompt.md`,
  });

  // 2. Learning resource catalogue schema & parity
  const rawCatalogue = JSON.parse(
    readFileSync(path.join(rootDir, 'resources/learning-catalogue/catalogue.json'), 'utf8'),
  ) as unknown;
  const parsedCatalogue = LearningResourceCatalogueFileSchema.parse(rawCatalogue);
  const catalogueMatches =
    JSON.stringify(parsedCatalogue) === JSON.stringify(DEFAULT_LEARNING_CATALOGUE);
  checks.push({
    name: 'learning_catalogue_parity',
    passed: catalogueMatches,
    detail: `${String(parsedCatalogue.resources.length)} curated resources verified (v${parsedCatalogue.catalogue_version})`,
  });

  // 3. Built-in rule resource references
  const curatedIds = new Set(parsedCatalogue.resources.map((r) => r.id));
  const missingRuleResources: string[] = [];
  for (const rule of BUILTIN_RULES) {
    for (const id of rule.resourceIds) {
      if (!curatedIds.has(id)) {
        missingRuleResources.push(`${rule.id}:${id}`);
      }
    }
  }
  checks.push({
    name: 'builtin_rule_resource_coverage',
    passed: missingRuleResources.length === 0,
    detail:
      missingRuleResources.length === 0
        ? `All ${String(BUILTIN_RULES.length)} built-in rules map to curated resources`
        : `Missing resources: ${missingRuleResources.join(', ')}`,
  });

  // 4. Environment configuration presets & SQS visibility invariant
  const envResults: string[] = [];
  let envsValid = true;
  for (const envName of ['development', 'staging', 'production'] as const) {
    try {
      const cfg = getEnvironmentConfig(envName);
      envResults.push(`${envName}(concurrency=${String(cfg.workerMaxConcurrency)})`);
    } catch (error) {
      envsValid = false;
      envResults.push(`${envName}:INVALID(${error instanceof Error ? error.message : 'error'})`);
    }
  }
  checks.push({
    name: 'environment_presets',
    passed: envsValid,
    detail: envResults.join(', '),
  });

  // 5. Source, infra, scripts, resources, and workflow secret hygiene + advisory-only enforcement
  const files = [
    ...collectFilesByExtension(path.join(rootDir, 'src'), ['.ts']),
    ...collectFilesByExtension(path.join(rootDir, 'infra'), ['.ts']),
    ...collectFilesByExtension(path.join(rootDir, 'scripts'), ['.ts']),
    ...collectFilesByExtension(path.join(rootDir, 'resources'), ['.json', '.yml', '.yaml']),
    ...collectFilesByExtension(path.join(rootDir, '.github/workflows'), ['.yml', '.yaml']),
  ];
  const violations: string[] = [];
  for (const filePath of files) {
    const relative = path.relative(rootDir, filePath).replace(/\\/g, '/');
    const content = readFileSync(filePath, 'utf8');
    for (const pattern of LITERAL_SECRET_PATTERNS) {
      if (pattern.test(content)) {
        violations.push(`secret_literal:${relative}`);
      }
    }
    if (
      relative.startsWith('src/') &&
      (content.includes('REQUEST_CHANGES') || content.includes("event: 'APPROVE'"))
    ) {
      violations.push(`non_advisory_review:${relative}`);
    }
  }
  checks.push({
    name: 'security_hygiene_scan',
    passed: violations.length === 0,
    detail:
      violations.length === 0
        ? `Scanned ${String(files.length)} files across src/, infra/, scripts/, resources/, and .github/workflows/ cleanly`
        : `Violations: ${violations.join(', ')}`,
  });

  // 6. Verify every GitHub Actions `uses:` directive is pinned to a 40-char commit SHA
  const workflowFiles = collectFilesByExtension(path.join(rootDir, '.github/workflows'), [
    '.yml',
    '.yaml',
  ]);
  const unpinnedActions: string[] = [];
  const usesPattern = /^\s*(?:-\s*)?uses:\s*([^\s#]+)/gm;
  const shaPinPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*@[0-9a-f]{40}$/;
  for (const wfPath of workflowFiles) {
    const relative = path.relative(rootDir, wfPath).replace(/\\/g, '/');
    const content = readFileSync(wfPath, 'utf8');
    for (const match of content.matchAll(usesPattern)) {
      const ref = match[1] ?? '';
      if (ref.startsWith('./')) {
        continue;
      }
      if (!shaPinPattern.test(ref)) {
        unpinnedActions.push(`${relative}:${ref}`);
      }
    }
  }
  checks.push({
    name: 'workflow_action_pinning',
    passed: unpinnedActions.length === 0,
    detail:
      unpinnedActions.length === 0
        ? `All GitHub Actions in ${String(workflowFiles.length)} workflow file(s) are pinned to commit SHAs`
        : `Unpinned actions: ${unpinnedActions.join(', ')}`,
  });

  return checks;
}

const checks = runReleaseReadinessChecks();
const allPassed = checks.every((c) => c.passed);

process.stdout.write(`${JSON.stringify({ ready: allPassed, checks }, null, 2)}\n`);
if (!allPassed) {
  process.stderr.write('Release readiness verification failed.\n');
  process.exit(1);
}
