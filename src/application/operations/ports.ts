import type { ReviewJobRepository, TransitionResult } from '../review-orchestrator/ports.js';
import type { ReviewQueueMessage } from '../webhook/ports.js';

export interface DlqMessage {
  readonly messageId: string;
  readonly receiptHandle: string;
  readonly body: string;
  readonly approximateReceiveCount?: number | undefined;
  readonly sentTimestamp?: string | undefined;
}

export interface DlqQueueAdapter {
  receiveBatch(maxMessages: number): Promise<DlqMessage[]>;
  sendToMainQueue(message: ReviewQueueMessage): Promise<void>;
  deleteFromDlq(receiptHandle: string): Promise<void>;
  releaseVisibility(receiptHandle: string): Promise<void>;
}

export interface OperatorReplayResetInput {
  readonly reviewId: string;
  readonly installationId?: number | undefined;
  readonly replayedBy: string;
  readonly reason: string;
  readonly replayedAt: string;
}

export interface OperatorReplayRepository extends Pick<
  ReviewJobRepository,
  | 'getById'
  | 'getInstallationStatus'
  | 'isRepositoryEnabled'
  | 'getPublication'
  | 'recordReplayMetadata'
> {
  isRepositoryConfigEnabled?(installationId: number, repositoryId: number): Promise<boolean>;
  resetForOperatorReplay(input: OperatorReplayResetInput): Promise<TransitionResult>;
}
