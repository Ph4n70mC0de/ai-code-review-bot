import { describe, expect, it } from 'vitest';
import { redactCodeSnippet, redactUntrustedText } from '../../../src/shared/redaction.js';

describe('shared secret redaction', () => {
  it('redacts GitHub tokens, OpenAI keys, AWS access keys, Bearer tokens, and PEM headers', () => {
    const snippet = [
      'const gh = "ghp_1234567890abcdef123456";',
      'const oai = "sk-proj-abcdef1234567890abcdef";',
      'const aws = "AKIAIOSFODNN7EXAMPLE";',
      'const auth = "Bearer top-secret-token";',
      'const pem = "-----BEGIN RSA PRIVATE KEY-----";',
    ].join('\n');

    const result = redactUntrustedText(snippet);
    expect(result.redacted).toBe(true);
    expect(result.redactionsCount).toBe(5);
    expect(result.text).not.toContain('ghp_1234567890abcdef123456');
    expect(result.text).not.toContain('sk-proj-abcdef1234567890abcdef');
    expect(result.text).not.toContain('AKIAIOSFODNN7EXAMPLE');
    expect(result.text).not.toContain('top-secret-token');
    expect(result.text).not.toContain('BEGIN RSA PRIVATE KEY');
    expect(redactCodeSnippet(snippet)).toBe(result.text);
  });

  it('leaves clean code untouched and reports zero redactions', () => {
    const clean = 'export function add(a: number, b: number): number { return a + b; }';
    const result = redactUntrustedText(clean);

    expect(result.redacted).toBe(false);
    expect(result.redactionsCount).toBe(0);
    expect(result.text).toBe(clean);
  });
});
