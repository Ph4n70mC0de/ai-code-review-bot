import { describe, expect, it } from 'vitest';
import { DynamoDBJobStore, type DynamoDBLike } from './store-dynamodb.js';
import { PutCommand, GetCommand, QueryCommand, UpdateCommand } from '@aws-sdk/lib-dynamodb';
import { StateConflictError } from './job-store.js';

/**
 * Fake document client: records commands and returns canned results,
 * emulating ConditionalCheckFailedException when a condition fails.
 */
function fakeClient(options: { existingByKey?: Map<string, Record<string, unknown>> }): {
  client: DynamoDBLike;
  commands: { name: string; input: Record<string, unknown> }[];
} {
  const commands: { name: string; input: Record<string, unknown> }[] = [];
  const conditionalFailure = { name: 'ConditionalCheckFailedException' };

  const client: DynamoDBLike = {
    send: async (command) => {
      const name = command.constructor.name;
      const input = (command as unknown as { input: Record<string, unknown> }).input;
      commands.push({ name, input });

      if (command instanceof PutCommand) {
        if (options.existingByKey?.has((input.Item as { jobKey: string }).jobKey)) {
          throw conditionalFailure;
        }
        return {};
      }
      if (command instanceof GetCommand) {
        const item = options.existingByKey?.get((input.Key as { jobKey: string }).jobKey);
        return { Item: item };
      }
      if (command instanceof QueryCommand) {
        // Emulate the jobKey GSI: filter the seed records on the key condition.
        const values = input.ExpressionAttributeValues as Record<string, unknown>;
        const wanted = values[':jobKey'];
        const items = [...(options.existingByKey?.values() ?? [])].filter(
          (item) => item.jobKey === wanted,
        );
        return { Items: items.slice(0, Number(input.Limit ?? items.length)) };
      }
      if (command instanceof UpdateCommand) {
        const expected = (input.ExpressionAttributeValues as Record<string, unknown>)[':expected'];
        if (expected !== 'QUEUED') {
          throw conditionalFailure;
        }
        return {
          Attributes: {
            jobId: 'job-1',
            state: (input.ExpressionAttributeValues as Record<string, unknown>)[':to'],
          },
        };
      }
      return {};
    },
  };
  return { client, commands };
}

const newJob = {
  jobId: 'job-1',
  jobKey: '421:98765:12:0f9a',
  installationId: 421,
  repositoryId: 98765,
  repositoryFullName: 'octocat/hello-world',
  pullRequestNumber: 12,
  headSha: '0f9a',
};

describe('DynamoDBJobStore', () => {
  it('puts new jobs with a uniqueness condition on jobKey', async () => {
    const { client, commands } = fakeClient({ existingByKey: new Map() });
    const store = new DynamoDBJobStore(client, 'jobs');

    const result = await store.createJobIfAbsent(newJob, '2026-09-05T10:00:00Z');
    expect(result.created).toBe(true);
    expect(result.job.state).toBe('RECEIVED');

    const put = commands.find((c) => c.name === 'PutCommand')!;
    expect(put.input.ConditionExpression).toContain('attribute_not_exists(jobKey)');
    expect(put.input.TableName).toBe('jobs');
  });

  it('returns the existing job when the key already exists', async () => {
    const existing = new Map<string, Record<string, unknown>>([
      [
        '421:98765:12:0f9a',
        { jobId: 'job-original', jobKey: '421:98765:12:0f9a', state: 'QUEUED' },
      ],
    ]);
    const { client } = fakeClient({ existingByKey: existing });
    const store = new DynamoDBJobStore(client, 'jobs');

    const result = await store.createJobIfAbsent(newJob, '2026-09-05T10:00:00Z');
    expect(result.created).toBe(false);
    expect(result.job.jobId).toBe('job-original');
  });

  it('transitions state with a conditional update and returns the new record', async () => {
    const { client, commands } = fakeClient({ existingByKey: new Map() });
    const store = new DynamoDBJobStore(client, 'jobs');

    const updated = await store.transitionState(
      'job-1',
      'QUEUED',
      'RUNNING',
      '2026-09-05T10:00:02Z',
      {
        startedAt: '2026-09-05T10:00:02Z',
      },
    );
    expect(updated.state).toBe('RUNNING');

    const update = commands.find((c) => c.name === 'UpdateCommand')!;
    expect(update.input.ConditionExpression).toBe('#state = :expected');
    expect((update.input.ExpressionAttributeNames as Record<string, string>)['#state']).toBe(
      'state',
    );
  });

  it('maps a failed condition to StateConflictError', async () => {
    const { client } = fakeClient({ existingByKey: new Map() });
    const store = new DynamoDBJobStore(client, 'jobs');

    await expect(
      store.transitionState('job-1', 'RUNNING', 'COMPLETED', '2026-09-05T10:00:02Z'),
    ).rejects.toBeInstanceOf(StateConflictError);
  });

  it('looks jobs up by key through the jobKey GSI', async () => {
    const existing = new Map<string, Record<string, unknown>>([
      [
        '421:98765:12:0f9a',
        { jobId: 'job-original', jobKey: '421:98765:12:0f9a', state: 'RECEIVED' },
      ],
    ]);
    const { client, commands } = fakeClient({ existingByKey: existing });
    const store = new DynamoDBJobStore(client, 'jobs', 'jobKey-index');

    const job = await store.getJobByKey('421:98765:12:0f9a');
    expect(job?.jobId).toBe('job-original');

    const query = commands.find((c) => c.name === 'QueryCommand')!;
    expect(query).toBeDefined();
    expect(query.input.IndexName).toBe('jobKey-index');
    expect(query.input.KeyConditionExpression).toBe('#jobKey = :jobKey');
  });
});
