/** Minimal typed surfaces for the endpoints the pipeline uses today. */

export interface PullRequest {
  number: number;
  title: string;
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
}
