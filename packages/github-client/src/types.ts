/** Minimal typed surfaces for the endpoints the pipeline uses today. */

export interface PullRequest {
  number: number;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  draft: boolean;
  base: { sha: string; ref: string };
  head: { sha: string; ref: string };
  changed_files?: number;
  additions?: number;
  deletions?: number;
}

export interface PullRequestFile {
  filename: string;
  status: 'added' | 'removed' | 'modified' | 'renamed' | 'changed' | 'unchanged' | 'copied';
  additions: number;
  deletions: number;
  changes: number;
  /** Unified diff patch, present unless the file is too large or binary. */
  patch?: string;
  /** For renamed files, the previous filename. */
  previous_filename?: string;
}

/**
 * Result of `GET /repos/{owner}/{repo}/contents/{path}`. The API returns
 * either a single file object or an array of directory entries; this type
 * covers the file case. Directory listings are handled by `getDirectoryListing`.
 */
export interface FileContent {
  type: 'file';
  name: string;
  path: string;
  /** Base64-encoded content when `encoding` is `base64`. */
  content: string;
  encoding: 'base64' | 'utf-8';
  /** Size in bytes, when GitHub provides it. */
  size?: number;
}

/** A single entry in a directory listing. */
export interface DirectoryEntry {
  type: 'file' | 'dir';
  name: string;
  path: string;
}
