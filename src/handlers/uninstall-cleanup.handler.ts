import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDbInstallationCleanupRepository } from '../adapters/persistence/dynamodb-installation-cleanup.repository.js';
import { UninstallCleanupService } from '../application/installation/uninstall-cleanup.service.js';
import type {
  BatchItemFailure,
  BatchResponse,
  DynamoDbStreamBatchEvent,
} from '../application/webhook/outbox-dispatcher.service.js';
import { loadBaseConfig } from '../shared/config.js';
import type { Logger } from '../shared/logger.js';
import { createLogger } from '../shared/logger.js';

export interface UninstallCleanupHandlerDeps {
  readonly cleanupService: Pick<UninstallCleanupService, 'cleanupInstallation'>;
  readonly logger: Logger;
}

function getRequiredEnv(name: string): string {
  const val = process.env[name];
  if (!val || val.trim().length === 0) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val.trim();
}

let cachedDefaultHandler: ((event: DynamoDbStreamBatchEvent) => Promise<BatchResponse>) | null =
  null;

/**
 * Processes DynamoDB Stream events where an `INSTALLATION` record enters status `deleted`,
 * triggering auditable cleanup without failing the entire batch on transient errors.
 */
export function createUninstallCleanupHandler(
  deps: UninstallCleanupHandlerDeps,
): (event: DynamoDbStreamBatchEvent) => Promise<BatchResponse> {
  return async (event: DynamoDbStreamBatchEvent): Promise<BatchResponse> => {
    const records = event.Records ?? [];
    const batchItemFailures: BatchItemFailure[] = [];
    const processedInstallations = new Set<number>();

    for (const record of records) {
      const failureId = record.dynamodb?.SequenceNumber ?? record.eventID ?? '';
      const eventId = record.eventID ?? failureId;
      if (record.eventName !== 'INSERT' && record.eventName !== 'MODIFY') {
        continue;
      }

      const image = record.dynamodb?.NewImage;
      if (!image) {
        continue;
      }

      if (image['entityType']?.S !== 'INSTALLATION' || image['status']?.S !== 'deleted') {
        continue;
      }

      // Defense-in-depth against stream recursion: only react on transitions into `deleted`.
      if (record.dynamodb?.OldImage?.['status']?.S === 'deleted') {
        continue;
      }

      const installationIdRaw = image['installationId']?.N;
      const installationId = installationIdRaw !== undefined ? Number(installationIdRaw) : NaN;
      if (!Number.isInteger(installationId) || installationId <= 0) {
        continue;
      }

      if (processedInstallations.has(installationId)) {
        continue;
      }
      processedInstallations.add(installationId);

      try {
        await deps.cleanupService.cleanupInstallation({
          installationId,
          trigger: 'webhook_uninstall',
          initiatedBy: 'github-installation-deleted-stream',
          reason: 'installation_deleted',
          dryRun: false,
          confirmed: true,
        });
      } catch (error) {
        deps.logger.error('Failed to process installation uninstall cleanup stream record', {
          installation_id: installationId,
          event_id: eventId,
          error,
        });
        if (failureId.length > 0) {
          batchItemFailures.push({ itemIdentifier: failureId });
        }
      }
    }

    return { batchItemFailures };
  };
}

function getDefaultHandler(): (event: DynamoDbStreamBatchEvent) => Promise<BatchResponse> {
  if (cachedDefaultHandler) {
    return cachedDefaultHandler;
  }

  const baseConfig = loadBaseConfig();
  const logger = createLogger({
    level: baseConfig.logLevel,
    baseContext: { component: 'uninstall-cleanup', app_env: baseConfig.appEnv },
  });

  const docClient = DynamoDBDocumentClient.from(
    new DynamoDBClient({ region: baseConfig.awsRegion }),
  );
  const repository = new DynamoDbInstallationCleanupRepository({
    docClient,
    tableName: getRequiredEnv('TABLE_NAME'),
  });
  const cleanupService = new UninstallCleanupService({
    repository,
    logger,
  });

  cachedDefaultHandler = createUninstallCleanupHandler({ cleanupService, logger });
  return cachedDefaultHandler;
}

/**
 * AWS Lambda entrypoint for DynamoDB Stream installation deletion cleanup.
 */
export async function handler(event: DynamoDbStreamBatchEvent): Promise<BatchResponse> {
  return getDefaultHandler()(event);
}
