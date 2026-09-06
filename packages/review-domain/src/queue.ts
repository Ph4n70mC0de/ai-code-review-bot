import type { JobMessage } from '@acrb/schemas';

/**
 * Transport for review jobs from the webhook receiver to workers. The webhook
 * path must never block on review work — send-and-acknowledge only.
 */
export interface ReviewJobQueue {
  send(message: JobMessage): Promise<void>;
}

/** In-memory queue for tests and local development. */
export class InMemoryQueue implements ReviewJobQueue {
  readonly messages: JobMessage[] = [];

  async send(message: JobMessage): Promise<void> {
    this.messages.push(message);
  }
}
