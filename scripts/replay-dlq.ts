import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDbReviewJobRepository } from '../src/adapters/persistence/dynamodb-review-job.repository.js';
import { SqsDlqAdapter } from '../src/adapters/queue/sqs-dlq.adapter.js';
import {
  DlqReplayService,
  type DlqOperationMode,
  type DlqReplayReport,
} from '../src/application/operations/dlq-replay.service.js';
import { createLogger } from '../src/shared/logger.js';

export interface ReplayCliConfig {
  readonly mode: DlqOperationMode;
  readonly dlqUrl?: string | undefined;
  readonly queueUrl?: string | undefined;
  readonly tableName?: string | undefined;
  readonly maxMessages: number;
  readonly dryRun: boolean;
  readonly confirmed: boolean;
  readonly purgeIneligible: boolean;
  readonly replayedBy?: string | undefined;
  readonly reason?: string | undefined;
  readonly reviewIdFilter?: string | undefined;
  readonly installationIdFilter?: number | undefined;
}

export function parseReplayCliArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): ReplayCliConfig {
  let mode: DlqOperationMode = 'inspect';
  let dlqUrl = env['REVIEW_DLQ_URL'];
  let queueUrl = env['REVIEW_QUEUE_URL'];
  let tableName = env['TABLE_NAME'];
  let maxMessages = 10;
  let forceDryRun = false;
  let confirmed = false;
  let purgeIneligible = false;
  let replayedBy: string | undefined;
  let reason: string | undefined;
  let reviewIdFilter: string | undefined;
  let installationIdFilter: number | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    switch (arg) {
      case '--mode':
        if (next === 'inspect' || next === 'replay') {
          mode = next;
          i += 1;
        } else {
          throw new Error(
            `Invalid --mode value: "${String(next)}". Expected "inspect" or "replay".`,
          );
        }
        break;
      case '--dlq-url':
        if (next !== undefined) {
          dlqUrl = next;
          i += 1;
        }
        break;
      case '--queue-url':
        if (next !== undefined) {
          queueUrl = next;
          i += 1;
        }
        break;
      case '--table-name':
        if (next !== undefined) {
          tableName = next;
          i += 1;
        }
        break;
      case '--max-messages':
        if (next !== undefined) {
          const parsed = Number(next);
          if (!Number.isInteger(parsed) || parsed <= 0) {
            throw new Error(
              `Invalid --max-messages value: "${next}". Expected a positive integer.`,
            );
          }
          maxMessages = parsed;
          i += 1;
        }
        break;
      case '--review-id':
        if (next !== undefined) {
          reviewIdFilter = next;
          i += 1;
        }
        break;
      case '--installation-id':
        if (next !== undefined) {
          const parsed = Number(next);
          if (!Number.isInteger(parsed) || parsed <= 0) {
            throw new Error(
              `Invalid --installation-id value: "${next}". Expected a positive integer.`,
            );
          }
          installationIdFilter = parsed;
          i += 1;
        }
        break;
      case '--replayed-by':
        if (next !== undefined) {
          replayedBy = next;
          i += 1;
        }
        break;
      case '--reason':
        if (next !== undefined) {
          reason = next;
          i += 1;
        }
        break;
      case '--dry-run':
        forceDryRun = true;
        break;
      case '--confirm':
        confirmed = true;
        break;
      case '--purge-ineligible':
        purgeIneligible = true;
        break;
      default:
        break;
    }
  }

  const dryRun = mode === 'inspect' || forceDryRun || !confirmed;

  return {
    mode,
    ...(dlqUrl !== undefined ? { dlqUrl } : {}),
    ...(queueUrl !== undefined ? { queueUrl } : {}),
    ...(tableName !== undefined ? { tableName } : {}),
    maxMessages,
    dryRun,
    confirmed,
    purgeIneligible,
    ...(replayedBy !== undefined ? { replayedBy } : {}),
    ...(reason !== undefined ? { reason } : {}),
    ...(reviewIdFilter !== undefined ? { reviewIdFilter } : {}),
    ...(installationIdFilter !== undefined ? { installationIdFilter } : {}),
  };
}

export async function runReplayCli(config: ReplayCliConfig): Promise<DlqReplayReport> {
  const requiresQueueUrl = config.mode === 'replay' && !config.dryRun;
  if (!config.dlqUrl || !config.tableName || (requiresQueueUrl && !config.queueUrl)) {
    throw new Error(
      'Missing required configuration: provide --dlq-url (or REVIEW_DLQ_URL), --table-name (or TABLE_NAME), and --queue-url (or REVIEW_QUEUE_URL) for live replay.',
    );
  }

  const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const repository = new DynamoDbReviewJobRepository({
    docClient,
    tableName: config.tableName,
  });
  const queue = new SqsDlqAdapter({
    dlqUrl: config.dlqUrl,
    mainQueueUrl: config.queueUrl ?? '',
  });
  const logger = createLogger({ level: 'info' });
  const service = new DlqReplayService({ queue, repository, logger });

  return service.execute({
    mode: config.mode,
    maxMessages: config.maxMessages,
    dryRun: config.dryRun,
    confirmed: config.confirmed,
    purgeIneligible: config.purgeIneligible,
    ...(config.replayedBy !== undefined ? { replayedBy: config.replayedBy } : {}),
    ...(config.reason !== undefined ? { reason: config.reason } : {}),
    ...(config.reviewIdFilter !== undefined ? { reviewIdFilter: config.reviewIdFilter } : {}),
    ...(config.installationIdFilter !== undefined
      ? { installationIdFilter: config.installationIdFilter }
      : {}),
  });
}

async function main(): Promise<void> {
  const config = parseReplayCliArgs(process.argv.slice(2));
  const report = await runReplayCli(config);
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  if (report.failedCount > 0) {
    process.exitCode = 1;
  }
}

const isDirectExecution =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'DLQ replay failed';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
