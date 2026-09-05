import { parse as parseYaml } from 'yaml';
import { RepositoryConfigSchema, type RepositoryConfig } from './repository-config.js';

/**
 * Parses a repository's `.ai-review.yml` content. Rejects unknown keys and
 * out-of-range values instead of silently accepting them; a malformed config
 * disables review for that repository rather than falling back to defaults
 * the repository owner never asked for.
 *
 * Returns null for empty content (no config file present).
 * Throws Error with a readable message on invalid content.
 */
export function parseRepositoryConfig(content: string | null | undefined): RepositoryConfig | null {
  if (content === null || content === undefined || content.trim() === '') {
    return null;
  }

  let raw: unknown;
  try {
    raw = parseYaml(content);
  } catch (error) {
    throw new Error(`Invalid YAML in repository configuration: ${(error as Error).message}`);
  }

  const result = RepositoryConfigSchema.safeParse(raw);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
      .join('; ');
    throw new Error(`Invalid repository configuration: ${issues}`);
  }

  return result.data;
}
