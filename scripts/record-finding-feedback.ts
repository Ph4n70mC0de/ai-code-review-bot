import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import {
  DynamoDbOperationalStore,
  type FindingFeedbackLabel,
} from '../src/adapters/persistence/dynamodb-operational-store.js';
import { createMetricsEmitter, type MetricsEmitter } from '../src/shared/metrics.js';

const VALID_LABELS: readonly FindingFeedbackLabel[] = [
  'valid',
  'false_positive',
  'noisy',
  'helpful',
];

export interface RecordFeedbackCliArgs {
  readonly tableName?: string | undefined;
  readonly reviewId: string;
  readonly findingId: string;
  readonly label: FindingFeedbackLabel;
  readonly recordedBy: string;
  readonly note?: string | undefined;
}

export interface RecordFeedbackCliResult {
  readonly recorded: true;
  readonly reviewId: string;
  readonly findingId: string;
  readonly label: FindingFeedbackLabel;
  readonly recordedAt: string;
}

export function parseFeedbackCliArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): RecordFeedbackCliArgs {
  let tableName = env['TABLE_NAME'];
  let reviewId: string | undefined;
  let findingId: string | undefined;
  let label: FindingFeedbackLabel | undefined;
  let recordedBy: string | undefined;
  let note: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    switch (arg) {
      case '--table-name':
        if (next !== undefined) {
          tableName = next;
          i += 1;
        }
        break;
      case '--review-id':
        if (next !== undefined) {
          reviewId = next;
          i += 1;
        }
        break;
      case '--finding-id':
        if (next !== undefined) {
          findingId = next;
          i += 1;
        }
        break;
      case '--label':
        if (next !== undefined && VALID_LABELS.includes(next as FindingFeedbackLabel)) {
          label = next as FindingFeedbackLabel;
          i += 1;
        } else {
          throw new Error(
            `Invalid --label value: "${String(next)}". Expected one of ${VALID_LABELS.join(', ')}.`,
          );
        }
        break;
      case '--recorded-by':
        if (next !== undefined) {
          recordedBy = next;
          i += 1;
        }
        break;
      case '--note':
        if (next !== undefined) {
          note = next;
          i += 1;
        }
        break;
      default:
        break;
    }
  }

  if (!reviewId || !findingId || !label || !recordedBy) {
    throw new Error(
      'Required flags: --review-id <id> --finding-id <id> --label <valid|false_positive|noisy|helpful> --recorded-by <operator> [--table-name <name>] [--note <text>].',
    );
  }

  return {
    ...(tableName !== undefined ? { tableName } : {}),
    reviewId,
    findingId,
    label,
    recordedBy,
    ...(note !== undefined ? { note } : {}),
  };
}

export async function runRecordFindingFeedbackCli(
  args: RecordFeedbackCliArgs,
  deps?: {
    readonly store?: Pick<DynamoDbOperationalStore, 'recordFindingFeedback'> | undefined;
    readonly metrics?: MetricsEmitter | undefined;
    readonly now?: (() => Date) | undefined;
  },
): Promise<RecordFeedbackCliResult> {
  const nowDate = (deps?.now ?? (() => new Date()))();
  const recordedAt = nowDate.toISOString();

  let store = deps?.store;
  if (!store) {
    if (!args.tableName) {
      throw new Error('Missing --table-name (or TABLE_NAME environment variable).');
    }
    const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
    store = new DynamoDbOperationalStore({
      docClient,
      tableName: args.tableName,
      maxReviewsPerInstallationPerHour: 30,
      maxWeeklyBudgetUsd: 150,
    });
  }

  await store.recordFindingFeedback({
    reviewId: args.reviewId,
    findingId: args.findingId,
    label: args.label,
    recordedBy: args.recordedBy,
    recordedAt,
    ...(args.note !== undefined ? { note: args.note } : {}),
  });

  const metrics =
    deps?.metrics ?? createMetricsEmitter({ environment: process.env['APP_ENV'] ?? 'production' });
  metrics.increment('FindingFeedback', 1, { label: args.label });

  return {
    recorded: true,
    reviewId: args.reviewId,
    findingId: args.findingId,
    label: args.label,
    recordedAt,
  };
}

async function main(): Promise<void> {
  const args = parseFeedbackCliArgs(process.argv.slice(2));
  const result = await runRecordFindingFeedbackCli(args);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

const isDirectExecution =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Finding feedback CLI failed';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
