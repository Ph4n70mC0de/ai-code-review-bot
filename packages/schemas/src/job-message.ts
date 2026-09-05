import { z } from 'zod';

/**
 * Payload enqueued for every review job. Created by the webhook receiver
 * (Phase 2/3) and consumed by review workers; this schema is the contract
 * between the two, so it lives in the shared schemas package.
 */
export const JobMessageSchema = z.object({
  jobId: z.string().min(8).max(64),

  installationId: z.number().int().positive(),
  repositoryId: z.number().int().positive(),
  pullRequestNumber: z.number().int().positive(),

  /** Head commit the review is pinned to. Lowercased on parse. */
  headSha: z
    .string()
    .regex(/^[0-9a-fA-F]{40}$/, 'headSha must be a 40-character commit SHA')
    .transform((sha) => sha.toLowerCase()),

  /** ISO-8601 timestamp of when the event was accepted. */
  submittedAt: z.string().datetime(),
});

export type JobMessage = z.infer<typeof JobMessageSchema>;

export function parseJobMessage(value: unknown): JobMessage {
  return JobMessageSchema.parse(value);
}

/**
 * Idempotency key for a review job, per the plan:
 * installation:repository:pull_request:head_sha. Duplicate webhook deliveries
 * for the same commit converge on this key.
 */
export function jobKey(
  message: Pick<JobMessage, 'installationId' | 'repositoryId' | 'pullRequestNumber' | 'headSha'>,
): string {
  return [
    message.installationId,
    message.repositoryId,
    message.pullRequestNumber,
    message.headSha,
  ].join(':');
}
