import type {
  PRMetadata,
  PullRequestDiff,
  PullRequestDataSource,
  ChangedFile,
  DirectoryEntry,
  FileContent,
} from './models.js';

/**
 * Loads a pull-request diff from a code-host data source and returns a
 * repository-neutral `PullRequestDiff`. The loader is stateless: it fetches
 * metadata and changed files in a single pass and returns. Surrounding context
 * (fetching full file contents, ranking) is the job of the `ContextBuilder`.
 */
export interface DiffLoader {
  load(
    repositoryFullName: string,
    repositoryId: number,
    pullRequestNumber: number,
    headSha: string,
  ): Promise<PullRequestDiff>;
}

/**
 * Default implementation that delegates to a `PullRequestDataSource`. The
 * data source is injected so tests can use an in-memory fake.
 */
export class GitHubDiffLoader implements DiffLoader {
  constructor(private readonly source: PullRequestDataSource) {}

  async load(
    repositoryFullName: string,
    repositoryId: number,
    pullRequestNumber: number,
    headSha: string,
  ): Promise<PullRequestDiff> {
    const [owner, repo] = repositoryFullName.split('/');
    if (!owner || !repo) {
      throw new Error(`invalid repositoryFullName "${repositoryFullName}"; expected "owner/repo"`);
    }

    const [metadata, changedFiles] = await Promise.all([
      this.source.getMetadata(owner, repo, pullRequestNumber),
      this.source.getChangedFiles(owner, repo, pullRequestNumber),
    ]);

    if (metadata.headSha.toLowerCase() !== headSha.toLowerCase()) {
      throw new Error(
        `head SHA mismatch: job is pinned to ${headSha} but the PR on GitHub is at ${metadata.headSha}`,
      );
    }

    return {
      repositoryFullName,
      repositoryId,
      pullRequestNumber,
      title: metadata.title,
      description: metadata.body,
      baseSha: metadata.baseSha,
      headSha: metadata.headSha,
      baseRef: metadata.baseRef,
      headRef: metadata.headRef,
      draft: metadata.draft,
      changedFiles,
    };
  }
}

/** In-memory `PullRequestDataSource` for tests and local development. */
export class InMemoryDataSource implements PullRequestDataSource {
  private readonly metadata = new Map<string, PRMetadata>();
  private readonly fileBatches = new Map<string, ChangedFile[]>();
  private readonly contents = new Map<string, string | null>();
  private readonly directories = new Map<string, DirectoryEntry[]>();

  setMetadata(number: number, data: PRMetadata): void {
    this.metadata.set(String(number), data);
  }

  setChangedFiles(number: number, files: ChangedFile[]): void {
    this.fileBatches.set(String(number), files);
  }

  setFileContent(
    owner: string,
    repo: string,
    path: string,
    ref: string,
    content: string | null,
  ): void {
    this.contents.set(this.contentKey(owner, repo, path, ref), content);
  }

  setDirectoryListing(
    owner: string,
    repo: string,
    path: string,
    ref: string,
    entries: DirectoryEntry[],
  ): void {
    this.directories.set(this.dirKey(owner, repo, path, ref), entries);
  }

  async getMetadata(_owner: string, _repo: string, number: number): Promise<PRMetadata> {
    const data = this.metadata.get(String(number));
    if (data === undefined) {
      throw new Error(`no metadata seeded for PR #${number}`);
    }
    return data;
  }

  async getChangedFiles(_owner: string, _repo: string, number: number): Promise<ChangedFile[]> {
    const files = this.fileBatches.get(String(number));
    if (files === undefined) {
      throw new Error(`no changed files seeded for PR #${number}`);
    }
    return files;
  }

  async getFileContents(
    _owner: string,
    _repo: string,
    path: string,
    ref: string,
  ): Promise<FileContent | null> {
    const key = this.contentKey(_owner, _repo, path, ref);
    if (this.contents.has(key)) {
      const content = this.contents.get(key);
      return { path, content: content ?? null };
    }
    return null;
  }

  async getDirectoryListing(
    _owner: string,
    _repo: string,
    path: string,
    ref: string,
  ): Promise<DirectoryEntry[]> {
    const key = this.dirKey(_owner, _repo, path, ref);
    return this.directories.get(key) ?? [];
  }

  private contentKey(owner: string, repo: string, path: string, ref: string): string {
    return `${owner}/${repo}:${path}:${ref}`;
  }

  private dirKey(owner: string, repo: string, path: string, ref: string): string {
    return `${owner}/${repo}:${path}:${ref}`;
  }
}
