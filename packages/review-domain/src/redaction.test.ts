import { describe, expect, it } from 'vitest';
import { redactSecrets } from './redaction.js';

describe('redactSecrets', () => {
  it('redacts AWS key IDs and session credentials', () => {
    const out = redactSecrets('export AWS_ACCESS_KEY_ID=AKIAIOSFODNN7EXAMPLE');
    expect(out).toContain('[REDACTED:AWS_ACCESS_KEY_ID]');
    expect(out).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(redactSecrets('ASIAEXAMPLEKEY1234567890ABCDEFGHIJ')).toContain(
      '[REDACTED:AWS_KEY_PAIR]',
    );
  });

  it('redacts GitHub, GitLab, Slack, and Google tokens', () => {
    expect(redactSecrets('token=ghp_1234567890abcdefghijklmnopqrstuvwxyz0001')).toContain(
      '[REDACTED:GITHUB_TOKEN]',
    );
    expect(redactSecrets('glpat-1234567890abcdefghijklmnopqr')).toContain(
      '[REDACTED:GITLAB_TOKEN]',
    );
    expect(redactSecrets('xoxb-123456789012-ABCDEFGHIJ')).toContain('[REDACTED:SLACK_TOKEN]');
    expect(redactSecrets('AIzaSyA_1234567890abcdefghijklmnopqrstuv')).toContain(
      '[REDACTED:GOOGLE_API_KEY]',
    );
  });

  it('redacts PEM private-key blocks', () => {
    const block = [
      '-----BEGIN PRIVATE KEY-----',
      'MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQ',
      '-----END PRIVATE KEY-----',
    ].join('\n');
    const out = redactSecrets(`const k = \`${block}\`; foo`);
    expect(out).toContain('[REDACTED:PRIVATE_KEY]');
    expect(out).not.toContain('BEGIN PRIVATE KEY');
  });

  it('redacts bearer and assignment-style secrets', () => {
    expect(redactSecrets('Authorization: Bearer abcdef0123456789abcdef0123456789abcdef')).toContain(
      '[REDACTED:BEARER]',
    );
    expect(redactSecrets("api_key = 'sk_live_abcdefghijklmnopqrstuvwxyz0123456789'")).toContain(
      '[REDACTED:API_KEY_ASSIGNMENT]',
    );
  });

  it('leaves ordinary code untouched', () => {
    expect(redactSecrets('const AKIA = 1; // comment')).toBe('const AKIA = 1; // comment');
    expect(redactSecrets('return fetchUser(id);')).toBe('return fetchUser(id);');
  });

  it('is idempotent and returns empty input unchanged', () => {
    expect(redactSecrets('')).toBe('');
    expect(redactSecrets(redactSecrets('ghp_1234567890abcdefghijklmnopqrstuvwxyz0001'))).toContain(
      '[REDACTED:GITHUB_TOKEN]',
    );
  });
});
