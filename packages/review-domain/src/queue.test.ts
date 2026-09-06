import { describe, expect, it } from 'vitest';
import { InMemoryQueue } from './queue.js';
import { SqsJobQueue, type SQSSendLike } from './queue-sqs.js';
import { parseJobMessage } from '@acrb/schemas';

const message = parseJobMessage({
  jobId: 'job-12345678',
  installationId: 421,
  repositoryId: 98765,
  pullRequestNumber: 12,
  headSha: '0f9a4b1e2c3d4e5f60718293a4b5c6d7e8f90a1b',
  submittedAt: '2026-09-05T10:00:00.000Z',
});

describe('InMemoryQueue', () => {
  it('captures sent messages', async () => {
    const queue = new InMemoryQueue();
    await queue.send(message);
    expect(queue.messages).toEqual([message]);
  });
});

describe('SqsJobQueue', () => {
  it('sends the job as a JSON message body to the configured queue', async () => {
    const sent: { queueUrl?: string; body?: string }[] = [];
    const client: SQSSendLike = {
      send: async (command) => {
        sent.push({ queueUrl: command.input.QueueUrl, body: command.input.MessageBody });
        return {};
      },
    };
    const queue = new SqsJobQueue(client, 'https://sqs.local/review-jobs');

    await queue.send(message);

    expect(sent).toHaveLength(1);
    expect(sent[0]!.queueUrl).toBe('https://sqs.local/review-jobs');
    expect(JSON.parse(sent[0]!.body!)).toMatchObject({ jobId: 'job-12345678' });
  });
});
