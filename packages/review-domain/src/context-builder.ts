import path from 'node:path';
import type {
  ChangedFile,
  ContextBuildOptions,
  FileContext,
  FileContent,
  FileType,
  PullRequestDiff,
  PullRequestDataSource,
  ReviewContext,
} from './models.js';
import { estimateTokens } from './token-utils.js';
import { classifyFile } from './file-classifier.js';
import { matchesGlob } from './glob-utils.js';

const DEFAULT_MAX_TOKENS = 8000;

/**
 * Builds the review context package that gets handed to the AI engine.
 *
 * Strategy:
 * 1. Classify and score every changed file by type.
 * 2. Fetch the full current content for changed source/test/config files.
 * 3. In `full` mode, discover sibling test files for changed source files.
 * 4. Sort by relevance, greedily include files until the token budget is hit.
 */
export class ContextBuilder {
  constructor(private readonly source: PullRequestDataSource) {}

  async build(diff: PullRequestDiff, options: ContextBuildOptions = {}): Promise<ReviewContext> {
    const maxTokens = options.maxTokens ?? DEFAULT_MAX_TOKENS;
    const reviewMode = options.reviewMode ?? 'full';
    const includePaths = options.includePaths ?? [];
    const excludePaths = options.excludePaths ?? [];

    const [owner, repo] = diff.repositoryFullName.split('/');
    if (!owner || !repo) {
      throw new Error(`invalid repositoryFullName "${diff.repositoryFullName}"`);
    }

    const ref = diff.headSha;
    const files: FileContext[] = [];
    const seen = new Set<string>();

    const addFile = (file: FileContext): void => {
      if (seen.has(file.path)) return;
      seen.add(file.path);
      files.push(file);
    };

    // Phase 1 — changed files from the diff.
    for (const changed of diff.changedFiles) {
      if (matchesGlob(changed.filename, excludePaths)) continue;

      const fileType = classifyFile(changed.filename);
      const score = scoreChangedFile(fileType);
      const content = await this.fetchContent(owner, repo, changed.filename, ref, reviewMode);

      addFile({
        path: changed.filename,
        fileType,
        content: content?.content ?? null,
        patch: changed.patch ?? null,
        relevanceScore: score,
        estimatedTokens: estimateTokens(content?.content ?? ''),
      });
    }

    // Phase 2 — in full/delta mode, fetch explicitly requested paths.
    if (reviewMode !== 'changed-only') {
      for (const includePath of includePaths) {
        if (seen.has(includePath)) continue;
        const content = await this.fetchContent(owner, repo, includePath, ref, reviewMode);
        if (content === null) continue;

        const fileType = classifyFile(includePath);
        addFile({
          path: includePath,
          fileType,
          content: content.content,
          patch: null,
          relevanceScore: 1.0,
          estimatedTokens: estimateTokens(content.content ?? ''),
        });
      }
    }

    // Phase 3 — in full mode, discover sibling test files for changed source.
    if (reviewMode === 'full') {
      const relatedPaths = this.discoverRelatedPaths(diff.changedFiles);
      for (const relatedPath of relatedPaths) {
        if (matchesGlob(relatedPath, excludePaths)) continue;
        if (seen.has(relatedPath)) continue;

        const fileType = classifyFile(relatedPath);
        if (fileType === 'docs' || fileType === 'other') continue;

        const content = await this.fetchContent(owner, repo, relatedPath, ref, reviewMode);
        if (content === null) continue;

        addFile({
          path: relatedPath,
          fileType,
          content: content.content,
          patch: null,
          relevanceScore: scoreRelatedFile(fileType),
          estimatedTokens: estimateTokens(content.content ?? ''),
        });
      }
    }

    // Sort by relevance descending, then by path for determinism.
    files.sort((a, b) => b.relevanceScore - a.relevanceScore || a.path.localeCompare(b.path));

    // Phase 4 — enforce token budget.
    let total = 0;
    let truncated = false;
    let truncatedReason: string | undefined;

    const included: FileContext[] = [];
    for (const file of files) {
      if (total + file.estimatedTokens > maxTokens) {
        truncated = true;
        truncatedReason = `dropped files beyond ${maxTokens} token budget`;
        break;
      }
      included.push(file);
      total += file.estimatedTokens;
    }

    return {
      diff,
      files: included,
      totalEstimatedTokens: total,
      truncated,
      truncatedReason,
    };
  }

  private async fetchContent(
    owner: string,
    repo: string,
    filePath: string,
    ref: string,
    reviewMode: NonNullable<ContextBuildOptions['reviewMode']>,
  ): Promise<FileContent | null> {
    if (reviewMode === 'changed-only') {
      return null;
    }
    return this.source.getFileContents(owner, repo, filePath, ref);
  }

  /**
   * Discovers related file paths to fetch for context: sibling test files for
   * changed source files. Returns deduplicated paths not already changed.
   */
  private discoverRelatedPaths(changedFiles: ChangedFile[]): string[] {
    const seen = new Set(changedFiles.map((f) => f.filename));
    const related: string[] = [];

    for (const changed of changedFiles) {
      const fileType = classifyFile(changed.filename);
      if (fileType !== 'source') continue;

      const dir = path.dirname(changed.filename);
      const base = path.basename(changed.filename);
      const dotIdx = base.lastIndexOf('.');
      if (dotIdx <= 0) continue;

      const stem = base.slice(0, dotIdx);
      const testCandidates = [
        `${dir}/${stem}.test.ts`,
        `${dir}/${stem}.spec.ts`,
        `${dir}/${stem}.test.tsx`,
        `${dir}/${stem}.spec.tsx`,
      ];

      for (const candidate of testCandidates) {
        if (!seen.has(candidate)) {
          seen.add(candidate);
          related.push(candidate);
        }
      }
    }

    return related;
  }
}

function scoreChangedFile(fileType: FileType): number {
  switch (fileType) {
    case 'source':
      return 1.0;
    case 'test':
      return 0.9;
    case 'dependency':
      return 0.85;
    case 'config':
      return 0.8;
    case 'docs':
      return 0.5;
    default:
      return 0.3;
  }
}

function scoreRelatedFile(fileType: FileType): number {
  switch (fileType) {
    case 'test':
      return 0.7;
    case 'source':
      return 0.6;
    case 'dependency':
      return 0.5;
    case 'config':
      return 0.4;
    default:
      return 0.2;
  }
}
