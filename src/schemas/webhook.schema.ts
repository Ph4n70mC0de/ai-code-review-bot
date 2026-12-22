import { z } from 'zod';

export interface WebhookHeaders {
  readonly signature256: string | undefined;
  readonly event: string | undefined;
  readonly deliveryId: string | undefined;
}

/**
 * Reads GitHub webhook headers case-insensitively.
 */
export function parseWebhookHeaders(
  headers: Readonly<Record<string, string | undefined>> | undefined,
): WebhookHeaders {
  if (!headers) {
    return {
      signature256: undefined,
      event: undefined,
      deliveryId: undefined,
    };
  }

  let signature256: string | undefined;
  let event: string | undefined;
  let deliveryId: string | undefined;

  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (lower === 'x-hub-signature-256') {
      signature256 = value;
    } else if (lower === 'x-github-event') {
      event = value;
    } else if (lower === 'x-github-delivery') {
      deliveryId = value;
    }
  }

  return { signature256, event, deliveryId };
}

export const PullRequestWebhookSchema = z.object({
  action: z.string().min(1),
  number: z.number().int().positive(),
  installation: z.object({
    id: z.number().int().positive(),
  }),
  repository: z.object({
    id: z.number().int().positive(),
    full_name: z.string().min(1),
  }),
  pull_request: z.object({
    number: z.number().int().positive(),
    draft: z.boolean().optional().default(false),
    head: z.object({
      sha: z.string().min(1),
      ref: z.string().min(1),
    }),
    base: z.object({
      sha: z.string().min(1),
      ref: z.string().min(1),
    }),
  }),
});

export const InstallationWebhookSchema = z.object({
  action: z.string().min(1),
  installation: z.object({
    id: z.number().int().positive(),
    account: z.object({
      id: z.number().int().positive(),
      login: z.string().min(1),
    }),
  }),
  repositories: z
    .array(
      z.object({
        id: z.number().int().positive(),
        full_name: z.string().min(1),
      }),
    )
    .optional()
    .default([]),
});

const RepoItemSchema = z.object({
  id: z.number().int().positive(),
  full_name: z.string().min(1),
});

export const InstallationRepositoriesWebhookSchema = z.object({
  action: z.enum(['added', 'removed']),
  installation: z.object({
    id: z.number().int().positive(),
  }),
  repositories_added: z.array(RepoItemSchema).optional().default([]),
  repositories_removed: z.array(RepoItemSchema).optional().default([]),
});

export const CheckRunWebhookSchema = z.object({
  action: z.string().min(1),
  installation: z.object({
    id: z.number().int().positive(),
  }),
  repository: z.object({
    id: z.number().int().positive(),
    full_name: z.string().min(1),
  }),
  check_run: z.object({
    id: z.number().int().positive(),
    head_sha: z.string().min(1),
    pull_requests: z
      .array(
        z.object({
          number: z.number().int().positive(),
          base: z
            .object({
              sha: z.string().min(1).optional(),
            })
            .optional(),
        }),
      )
      .optional()
      .default([]),
  }),
});

export const ReviewQueueMessageSchema = z.object({
  reviewId: z.string().min(1),
  outboxId: z.string().min(1),
  deliveryId: z.string().min(1),
  correlationId: z.string().min(1),
  installationId: z.number().int().positive(),
  repositoryId: z.number().int().positive(),
  repositoryFullName: z.string().min(1),
  pullNumber: z.number().int().positive(),
  headSha: z.string().min(1),
  baseSha: z.string().min(1),
  reviewProfileVersion: z.string().min(1),
  enqueuedAt: z.string().min(1),
  checkRunId: z.number().int().positive().optional(),
  publicationVersion: z.string().min(1).optional(),
});

export type ReviewQueueMessageParsed = z.infer<typeof ReviewQueueMessageSchema>;
