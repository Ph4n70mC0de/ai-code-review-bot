import type { ChangedFile, PullRequestDiff, ReviewContext } from '@acrb/review-domain';
import type { InMemoryDataSource } from '@acrb/review-domain';
import { ContextBuilder } from '@acrb/review-domain';

const HEAD_SHA = '0f9a4b1e2c3d4e5f60718293a4b5c6d7e8f90a1b';

/** Builds a ReviewContext for tests using the ContextBuilder with a delta mode. */
export async function createReviewContext(
  source: InMemoryDataSource,
  changedFiles: ChangedFile[],
  overrides: Partial<PullRequestDiff> = {},
): Promise<ReviewContext> {
  const diff: PullRequestDiff = {
    repositoryFullName: 'octocat/hello-world',
    repositoryId: 98765,
    pullRequestNumber: 12,
    title: 'Test PR',
    description: null,
    baseSha: '1'.repeat(40),
    headSha: HEAD_SHA,
    baseRef: 'main',
    headRef: 'feature/test',
    draft: false,
    changedFiles,
    ...overrides,
  };

  const builder = new ContextBuilder(source);
  return builder.build(diff, { reviewMode: 'delta' });
}
