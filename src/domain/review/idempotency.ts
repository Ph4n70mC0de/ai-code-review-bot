export interface ReviewIdentityInput {
  readonly installationId: number;
  readonly repositoryId: number;
  readonly pullNumber: number;
  readonly headSha: string;
  readonly reviewProfileVersion: string;
}

function assertPositiveInteger(value: number, name: string): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function assertNonEmptyString(value: string, name: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`${name} must be a non-empty string`);
  }
  return trimmed;
}

/**
 * Delivery idempotency key: `delivery#{x_github_delivery}`
 */
export function buildDeliveryKey(deliveryId: string): string {
  return `delivery#${assertNonEmptyString(deliveryId, 'deliveryId')}`;
}

/**
 * Logical review identity: `review#{installation_id}#{repository_id}#{pull_number}#{head_sha}#{review_profile_version}`
 */
export function buildReviewIdentity(input: ReviewIdentityInput): string {
  const installationId = assertPositiveInteger(input.installationId, 'installationId');
  const repositoryId = assertPositiveInteger(input.repositoryId, 'repositoryId');
  const pullNumber = assertPositiveInteger(input.pullNumber, 'pullNumber');
  const headSha = assertNonEmptyString(input.headSha, 'headSha');
  const profileVersion = assertNonEmptyString(input.reviewProfileVersion, 'reviewProfileVersion');

  return `review#${String(installationId)}#${String(repositoryId)}#${String(pullNumber)}#${headSha}#${profileVersion}`;
}

/**
 * Outbox identity key: `outbox#{review_identity}`
 */
export function buildOutboxKey(reviewIdentity: string): string {
  return `outbox#${assertNonEmptyString(reviewIdentity, 'reviewIdentity')}`;
}

/**
 * Publication identity key: `publication#{review_identity}#{publication_version}`
 */
export function buildPublicationKey(reviewIdentity: string, publicationVersion: string): string {
  return `publication#${assertNonEmptyString(reviewIdentity, 'reviewIdentity')}#${assertNonEmptyString(
    publicationVersion,
    'publicationVersion',
  )}`;
}

/**
 * Review finding sort key: `FINDING#{finding_id}`
 */
export function buildFindingSortKey(findingId: string): string {
  return `FINDING#${assertNonEmptyString(findingId, 'findingId')}`;
}

/**
 * Installation record key: `installation#{installation_id}`
 */
export function buildInstallationKey(installationId: number): string {
  return `installation#${String(assertPositiveInteger(installationId, 'installationId'))}`;
}

/**
 * Repository-installation record key: `repo#{installation_id}#{repository_id}`
 */
export function buildRepositoryInstallationKey(
  installationId: number,
  repositoryId: number,
): string {
  return `repo#${String(assertPositiveInteger(installationId, 'installationId'))}#${String(
    assertPositiveInteger(repositoryId, 'repositoryId'),
  )}`;
}

/**
 * GSI1 partition key for querying pending/queued jobs for a pull request.
 */
export function buildPullRequestJobsGsiKey(
  installationId: number,
  repositoryId: number,
  pullNumber: number,
): string {
  return `PR#${String(assertPositiveInteger(installationId, 'installationId'))}#${String(
    assertPositiveInteger(repositoryId, 'repositoryId'),
  )}#${String(assertPositiveInteger(pullNumber, 'pullNumber'))}`;
}

/**
 * GSI2 partition key scoping repository-installations, jobs, outbox items, and publications
 * by `installationId` so uninstall cleanup never requires a DynamoDB table scan.
 */
export function buildInstallationItemsGsiKey(installationId: number): string {
  return `install-items#${String(assertPositiveInteger(installationId, 'installationId'))}`;
}

/**
 * Immutable operator/stream cleanup audit key: `cleanup#{installation_id}#{cleanup_id}`.
 */
export function buildInstallationCleanupAuditKey(
  installationId: number,
  cleanupId: string,
): string {
  return `cleanup#${String(assertPositiveInteger(installationId, 'installationId'))}#${assertNonEmptyString(
    cleanupId,
    'cleanupId',
  )}`;
}

/**
 * Extracts `installationId` from a canonical `review#{installationId}#...` key, or null.
 */
export function extractInstallationIdFromReviewId(reviewId: string): number | null {
  if (!reviewId.startsWith('review#')) {
    return null;
  }
  const secondSegment = reviewId.split('#')[1];
  if (secondSegment === undefined || !/^[1-9][0-9]*$/.test(secondSegment)) {
    return null;
  }
  const parsed = Number(secondSegment);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}
