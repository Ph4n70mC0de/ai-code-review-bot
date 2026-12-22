import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDbInstallationCleanupRepository } from '../src/adapters/persistence/dynamodb-installation-cleanup.repository.js';
import {
  type CleanupInstallationResult,
  UninstallCleanupService,
} from '../src/application/installation/uninstall-cleanup.service.js';
import { createLogger } from '../src/shared/logger.js';

export interface CleanupCliConfig {
  readonly installationId?: number | undefined;
  readonly tableName?: string | undefined;
  readonly initiatedBy?: string | undefined;
  readonly reason?: string | undefined;
  readonly retentionDays: number;
  readonly dryRun: boolean;
  readonly confirmed: boolean;
}

export function parseCleanupCliArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): CleanupCliConfig {
  let installationId: number | undefined;
  let tableName = env['TABLE_NAME'];
  let initiatedBy: string | undefined;
  let reason: string | undefined;
  let retentionDays = 30;
  let forceDryRun = false;
  let confirmed = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    switch (arg) {
      case '--installation-id':
        if (next !== undefined) {
          const parsed = Number(next);
          if (!Number.isInteger(parsed) || parsed <= 0) {
            throw new Error(
              `Invalid --installation-id value: "${next}". Expected a positive integer.`,
            );
          }
          installationId = parsed;
          i += 1;
        }
        break;
      case '--table-name':
        if (next !== undefined) {
          tableName = next;
          i += 1;
        }
        break;
      case '--initiated-by':
        if (next !== undefined) {
          initiatedBy = next;
          i += 1;
        }
        break;
      case '--reason':
        if (next !== undefined) {
          reason = next;
          i += 1;
        }
        break;
      case '--retention-days':
        if (next !== undefined) {
          const parsed = Number(next);
          if (!Number.isInteger(parsed) || parsed <= 0) {
            throw new Error(
              `Invalid --retention-days value: "${next}". Expected a positive integer.`,
            );
          }
          retentionDays = parsed;
          i += 1;
        }
        break;
      case '--dry-run':
        forceDryRun = true;
        break;
      case '--confirm':
        confirmed = true;
        break;
      default:
        break;
    }
  }

  const dryRun = forceDryRun || !confirmed;

  return {
    ...(installationId !== undefined ? { installationId } : {}),
    ...(tableName !== undefined ? { tableName } : {}),
    ...(initiatedBy !== undefined ? { initiatedBy } : {}),
    ...(reason !== undefined ? { reason } : {}),
    retentionDays,
    dryRun,
    confirmed,
  };
}

export async function runCleanupCli(config: CleanupCliConfig): Promise<CleanupInstallationResult> {
  if (!config.installationId || !config.tableName) {
    throw new Error(
      'Missing required options: provide --installation-id <id> and --table-name <name> (or TABLE_NAME).',
    );
  }
  if (!config.dryRun && (!config.initiatedBy || !config.reason)) {
    throw new Error(
      'Live cleanup requires --initiated-by <operator> and --reason "<explanation>".',
    );
  }

  const docClient = DynamoDBDocumentClient.from(new DynamoDBClient({}));
  const repository = new DynamoDbInstallationCleanupRepository({
    docClient,
    tableName: config.tableName,
  });
  const logger = createLogger({ level: 'info' });
  const service = new UninstallCleanupService({ repository, logger });

  return service.cleanupInstallation({
    installationId: config.installationId,
    trigger: 'operator_cli',
    initiatedBy: config.initiatedBy ?? 'operator-dry-run',
    reason: config.reason ?? 'operator-dry-run',
    auditRetentionDays: config.retentionDays,
    dryRun: config.dryRun,
    confirmed: config.confirmed,
  });
}

async function main(): Promise<void> {
  const config = parseCleanupCliArgs(process.argv.slice(2));
  const result = await runCleanupCli(config);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

const isDirectExecution =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Installation cleanup failed';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
