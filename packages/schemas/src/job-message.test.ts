import { describe, expect, it } from 'vitest';
import { jobKey, JobMessageSchema } from './job-message.js';

const validMessage = {
  jobId: 'job-12345678',
  installationId: 421,
  repositoryId: 98765,
  pullRequestNumber: 12,
  headSha: '0F9A4B1E2C3D4E5F60718293A4B5C6D7E8F90A1B',
  submittedAt: '2026-09-05T10:00:00.000Z',
};

describe('JobMessageSchema', () => {
  it('accepts a valid job message', () => {
    const parsed = JobMessageSchema.parse(validMessage);
    expect(parsed.headSha).toBe('0f9a4b1e2c3d4e5f60718293a4b5c6d7e8f90a1b');
  });

  it('rejects a malformed head SHA', () => {
    const result = JobMessageSchema.safeParse({ ...validMessage, headSha: 'abc123' });
    expect(result.success).toBe(false);
  });

  it('rejects non-positive repository ids', () => {
    const result = JobMessageSchema.safeParse({ ...validMessage, repositoryId: 0 });
    expect(result.success).toBe(false);
  });
});

describe('jobKey', () => {
  it('builds the installation:repo:pr:sha idempotency key', () => {
    const parsed = JobMessageSchema.parse(validMessage);
    expect(jobKey(parsed)).toBe('421:98765:12:0f9a4b1e2c3d4e5f60718293a4b5c6d7e8f90a1b');
  });
});
