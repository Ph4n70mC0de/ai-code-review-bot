import { z } from 'zod';

/**
 * Pull-request webhook payload normalizer.
 *
 * Only the subset of the payload the pipeline needs is extracted, and only
 * actions that can change reviewable code produce a review job (opened,
 * reopened, synchronize, ready_for_review). Everything else is explicitly
 * ignored — with a reason — so webhook volume stays cheap and logs explain
 * why a delivery produced no review.
 */

export const RELEVANT_ACTIONS = ['opened', 'reopened', 'synchronize', 'ready_for_review'] as const;

const PayloadSchema = z.object({
  action: z.string(),
  number: z.number().int().positive(),
  pull_request: z.object({
    draft: z.boolean(),
    head: z.object({
      sha: z.string().regex(/^[0-9a-fA-F]{40}$/),
    }),
  }),
  repository: z.object({
    id: z.number().int().positive(),
    full_name: z.string().min(1).max(200),
  }),
  installation: z.object({ id: z.number().int().positive() }).optional(),
});

export interface NormalizedEvent {
  action: string;
  pullRequestNumber: number;
  repositoryId: number;
  repositoryFullName: string;
  installationId: number;
  headSha: string;
  /** Lowercased head SHA. */
}

export type NormalizeResult =
  { accepted: true; event: NormalizedEvent } | { accepted: false; reason: string };

export function normalizePullRequestEvent(eventName: string, payload: unknown): NormalizeResult {
  if (eventName !== 'pull_request') {
    return { accepted: false, reason: `unsupported event: ${eventName}` };
  }

  const parsed = PayloadSchema.safeParse(payload);
  if (!parsed.success) {
    return { accepted: false, reason: 'malformed pull_request payload' };
  }
  const data = parsed.data;

  const installationId = data.installation?.id;
  if (installationId === undefined) {
    return { accepted: false, reason: 'missing installation (event not from a GitHub App)' };
  }

  if (!(RELEVANT_ACTIONS as readonly string[]).includes(data.action)) {
    return { accepted: false, reason: `action does not change reviewable code: ${data.action}` };
  }

  if (data.pull_request.draft) {
    // Drafts are not reviewed until marked ready. Per-repository
    // run_on_draft handling arrives with repository config storage.
    return { accepted: false, reason: 'pull request is a draft' };
  }

  return {
    accepted: true,
    event: {
      action: data.action,
      pullRequestNumber: data.number,
      repositoryId: data.repository.id,
      repositoryFullName: data.repository.full_name,
      installationId,
      headSha: data.pull_request.head.sha.toLowerCase(),
    },
  };
}
