import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { DynamoDBDocumentClient } from '@aws-sdk/lib-dynamodb';
import { DynamoDbOperationalStore } from '../src/adapters/persistence/dynamodb-operational-store.js';
import {
  type RepositoryConfig,
  RepositoryConfigSchema,
} from '../src/domain/policies/repository-config.js';

export type RepoConfigAction = 'get' | 'set' | 'delete';

export interface ManageRepoConfigCliArgs {
  readonly action: RepoConfigAction;
  readonly tableName?: string | undefined;
  readonly installationId: number;
  readonly repositoryId: number;
  readonly configJson?: string | undefined;
}

export function parseRepoConfigCliArgs(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): ManageRepoConfigCliArgs {
  let action: RepoConfigAction | undefined;
  let tableName = env['TABLE_NAME'];
  let installationId: number | undefined;
  let repositoryId: number | undefined;
  let configJson: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = argv[i + 1];
    switch (arg) {
      case '--action':
        if (next === 'get' || next === 'set' || next === 'delete') {
          action = next;
          i += 1;
        } else {
          throw new Error(
            `Invalid --action value: "${String(next)}". Expected "get", "set", or "delete".`,
          );
        }
        break;
      case '--table-name':
        if (next !== undefined) {
          tableName = next;
          i += 1;
        }
        break;
      case '--installation-id':
        if (next !== undefined) {
          const parsed = Number(next);
          if (!Number.isInteger(parsed) || parsed <= 0) {
            throw new Error(`Invalid --installation-id: "${next}".`);
          }
          installationId = parsed;
          i += 1;
        }
        break;
      case '--repository-id':
        if (next !== undefined) {
          const parsed = Number(next);
          if (!Number.isInteger(parsed) || parsed <= 0) {
            throw new Error(`Invalid --repository-id: "${next}".`);
          }
          repositoryId = parsed;
          i += 1;
        }
        break;
      case '--config-json':
        if (next !== undefined) {
          configJson = next;
          i += 1;
        }
        break;
      default:
        break;
    }
  }

  if (!action || installationId === undefined || repositoryId === undefined) {
    throw new Error(
      'Required flags: --action <get|set|delete> --installation-id <id> --repository-id <id> [--table-name <name>] [--config-json <json>].',
    );
  }
  if (action === 'set' && !configJson) {
    throw new Error('--config-json is required when --action set is specified.');
  }

  return {
    action,
    ...(tableName !== undefined ? { tableName } : {}),
    installationId,
    repositoryId,
    ...(configJson !== undefined ? { configJson } : {}),
  };
}

export async function runManageRepoConfigCli(
  args: ManageRepoConfigCliArgs,
  storeOverride?: Pick<
    DynamoDbOperationalStore,
    'getRepositoryConfig' | 'putRepositoryConfig' | 'deleteRepositoryConfig'
  >,
): Promise<RepositoryConfig | null | { readonly deleted: true }> {
  let store = storeOverride;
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

  if (args.action === 'get') {
    return store.getRepositoryConfig(args.installationId, args.repositoryId);
  }

  if (args.action === 'delete') {
    await store.deleteRepositoryConfig(args.installationId, args.repositoryId);
    return { deleted: true };
  }

  const rawJson = JSON.parse(args.configJson ?? '{}') as unknown;
  const parsed = RepositoryConfigSchema.parse(rawJson);
  await store.putRepositoryConfig(args.installationId, args.repositoryId, parsed);
  return parsed;
}

async function main(): Promise<void> {
  const args = parseRepoConfigCliArgs(process.argv.slice(2));
  const result = await runManageRepoConfigCli(args);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

const isDirectExecution =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Repository config CLI failed';
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
