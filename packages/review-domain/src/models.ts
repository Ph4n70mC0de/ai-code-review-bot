/**
 * Repository-neutral domain models for the review pipeline.
 *
 * These types are shared across the diff loader, context builder, analyzers,
 * AI engine, and policy layers. They never reference GitHub-specific fields
 * directly so the domain can outlive a single code host.
 */

/** Status of a file as reported by the code host. */
export type ChangeStatus = 'added' | 'removed' | 'modified' | 'renamed' | 'copied';

/**
 * A file changed in the pull request, with its unified-diff patch when the
 * code host provides one. Patches may be absent for very large or binary files.
 */
export interface ChangedFile {
  filename: string;
  status: ChangeStatus;
  additions: number;
  deletions: number;
  changes: number;
  /** Unified-diff patch; absent for binary files or files exceeding the size limit. */
  patch?: string;
  /** Previous filename, present when status is `renamed` or `copied`. */
  previousFilename?: string;
}

/** Pull-request metadata extracted from the code host. */
export interface PRMetadata {
  number: number;
  title: string;
  body: string | null;
  draft: boolean;
  baseSha: string;
  baseRef: string;
  headSha: string;
  headRef: string;
}

/** A file's contents as returned by the code-host contents API. */
export interface FileContent {
  path: string;
  /** Decoded UTF-8 text, or null when the file is binary or too large to fetch. */
  content: string | null;
}

/**
 * File type classification, inferred from the file path and content. Used by
 * the context builder to prioritize which surrounding files are worth fetching.
 */
export type FileType = 'source' | 'test' | 'config' | 'docs' | 'dependency' | 'other';

/** How the review was kicked off relative to the base branch. */
export type ReviewMode = 'full' | 'delta' | 'changed-only';

/**
 * Source from which pull-request data is fetched. Implementations adapt a
 * specific code host (GitHub, GitLab, etc.) to the repository-neutral types
 * above. The domain layer never calls the code-host API directly.
 */
export interface PullRequestDataSource {
  /** Fetches PR metadata (title, description, SHAs, draft status). */
  getMetadata(owner: string, repo: string, number: number): Promise<PRMetadata>;
  /** Fetches the list of changed files, each with its patch. */
  getChangedFiles(owner: string, repo: string, number: number): Promise<ChangedFile[]>;
  /** Fetches a single file's decoded contents at the given ref. Returns null if absent. */
  getFileContents(
    owner: string,
    repo: string,
    path: string,
    ref: string,
  ): Promise<FileContent | null>;
  /** Lists the immediate entries of a directory at the given ref. */
  getDirectoryListing(
    owner: string,
    repo: string,
    path: string,
    ref: string,
  ): Promise<DirectoryEntry[]>;
}

/** A single entry returned by a directory listing. */
export interface DirectoryEntry {
  type: 'file' | 'dir';
  name: string;
  path: string;
}

/**
 * A fully resolved pull-request diff — the starting point for context building.
 * Built once per review job and never mutated thereafter.
 */
export interface PullRequestDiff {
  repositoryFullName: string;
  repositoryId: number;
  pullRequestNumber: number;
  title: string;
  description: string | null;
  baseSha: string;
  headSha: string;
  baseRef: string;
  headRef: string;
  draft: boolean;
  changedFiles: ChangedFile[];
}

/**
 * An enriched file included in the review context. The context builder assigns
 * a relevance score by file type, change size, and relationship to other
 * changed files (imports, sibling tests, config).
 */
export interface FileContext {
  path: string;
  fileType: FileType;
  /** Decoded file content, or null when the file is binary or could not be fetched. */
  content: string | null;
  /** The diff patch for this file if it was changed in the PR. */
  patch: string | null;
  /** 0..1 — higher means the context builder decided this file is more relevant. */
  relevanceScore: number;
  /** Estimated tokens in `content`, used for budget enforcement. */
  estimatedTokens: number;
}

/**
 * The final context package handed to the AI review engine. Files are ranked by
 * relevance and trimmed so the total token estimate stays within budget. When
 * the budget is exceeded, lower-ranked files are dropped and `truncated` is set
 * so the pipeline knows context was lost.
 */
export interface ReviewContext {
  diff: PullRequestDiff;
  files: FileContext[];
  /** Sum of `estimatedTokens` across all included files. */
  totalEstimatedTokens: number;
  /** True when files were dropped to fit the token budget. */
  truncated: boolean;
  /** Human-readable reason, populated when `truncated` is true. */
  truncatedReason?: string;
}

/** Options that tune context building per repository or review mode. */
export interface ContextBuildOptions {
  /** Maximum estimated tokens to include; defaults to 8000. */
  maxTokens?: number;
  /** Review mode: `full` fetches surrounding files, `delta` only changed files. */
  reviewMode?: ReviewMode;
  /** Extra glob patterns of files to always fetch, regardless of ranking. */
  includePaths?: string[];
  /** Glob patterns of files to never fetch, regardless of ranking. */
  excludePaths?: string[];
}

/** Result of parsing a `package.json` or similar manifest. */
export interface ManifestInfo {
  language: string;
  framework?: string;
  packageName: string;
  dependencies: Record<string, string>;
  devDependencies: Record<string, string>;
}
