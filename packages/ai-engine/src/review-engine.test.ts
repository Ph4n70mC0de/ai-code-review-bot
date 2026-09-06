import { describe, expect, it } from 'vitest';
import { ReviewEngine, parseModelOutput } from './review-engine.js';
import { FakeAIProvider } from './provider.js';
import type { AIReviewFinding } from './types.js';
import { InMemoryDataSource, ContextBuilder } from '@acrb/review-domain';
import type { ChangedFile, PRMetadata, PullRequestDiff, ReviewContext } from '@acrb/review-domain';

const HEAD_SHA = '0f9a4b1e2c3d4e5f60718293a4b5c6d7e8f90a1b';

function prMetadata(): PRMetadata {
  return {
    number: 12,
    title: 'Test PR',
    body: null,
    draft: false,
    baseSha: '1'.repeat(40),
    baseRef: 'main',
    headSha: HEAD_SHA,
    headRef: 'feature/test',
  };
}

async function makeContext(
  changedFiles: ChangedFile[],
  fileContents: Record<string, string> = {},
): Promise<ReviewContext> {
  const source = new InMemoryDataSource();
  source.setMetadata(12, prMetadata());
  source.setChangedFiles(12, changedFiles);
  for (const [filePath, content] of Object.entries(fileContents)) {
    source.setFileContent('octocat', 'hello-world', filePath, HEAD_SHA, content);
  }

  const diff: PullRequestDiff = {
    repositoryFullName: 'octocat/hello-world',
    repositoryId: 98765,
    pullRequestNumber: 12,
    title: 'Test PR',
    description: null,
    baseSha: '1'.repeat(40),
    headSha: HEAD_SHA,
    baseRef: 'main',
    headRef: 'feature/test',
    draft: false,
    changedFiles,
  };

  const builder = new ContextBuilder(source);
  return builder.build(diff, { reviewMode: 'delta' });
}

const VALID_FINDING_JSON = JSON.stringify({
  ruleId: 'AI-TYP-001',
  category: 'correctness',
  severity: 'medium',
  confidence: 0.85,
  file: 'src/login.ts',
  startLine: 42,
  endLine: 42,
  title: 'Potential null reference',
  explanation: 'The variable user could be null when calling user.id on line 42.',
  evidence: 'Line 42: const id = user.id;',
  recommendation: 'Add a null check before accessing user.id.',
});

const LOGIN_CHANGED_FILE: ChangedFile = {
  filename: 'src/login.ts',
  status: 'modified',
  additions: 1,
  deletions: 0,
  changes: 1,
  patch: '@@ diff @@',
};

describe('parseModelOutput', () => {
  it('parses a bare JSON array', () => {
    const result = parseModelOutput(`[${VALID_FINDING_JSON}]`);
    expect(result).toHaveLength(1);
    expect(result[0]?.ruleId).toBe('AI-TYP-001');
  });

  it('parses JSON wrapped in markdown code fences', () => {
    const result = parseModelOutput('```json\n' + `[${VALID_FINDING_JSON}]` + '\n```');
    expect(result).toHaveLength(1);
  });

  it('returns empty array for empty content', () => {
    expect(parseModelOutput('')).toEqual([]);
    expect(parseModelOutput('   ')).toEqual([]);
  });

  it('returns empty array for literal empty JSON array', () => {
    expect(parseModelOutput('[]')).toEqual([]);
  });

  it('throws on non-array JSON', () => {
    expect(() => parseModelOutput('{"not": "an array"}')).toThrow('not a JSON array');
  });
});

describe('ReviewEngine', () => {
  it('returns validated findings from a clean JSON response', async () => {
    const provider = new FakeAIProvider([{ content: `[${VALID_FINDING_JSON}]` }]);
    const engine = new ReviewEngine(provider);
    const context = await makeContext([LOGIN_CHANGED_FILE]);

    const findings = await engine.review(context, []);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.ruleId).toBe('AI-TYP-001');
    expect(findings[0]?.filePath).toBe('src/login.ts');
    expect(findings[0]?.confidence).toBe(0.85);
  });

  it('returns empty array for an empty JSON response', async () => {
    const provider = new FakeAIProvider([{ content: '[]' }]);
    const engine = new ReviewEngine(provider);
    const context = await makeContext([LOGIN_CHANGED_FILE]);

    const findings = await engine.review(context, []);
    expect(findings).toEqual([]);
  });

  it('strips markdown code fences from the response', async () => {
    const provider = new FakeAIProvider([
      { content: '```json\n' + `[${VALID_FINDING_JSON}]` + '\n```' },
    ]);
    const engine = new ReviewEngine(provider);
    const context = await makeContext([LOGIN_CHANGED_FILE]);

    const findings = await engine.review(context, []);
    expect(findings).toHaveLength(1);
  });

  it('filters findings below the confidence threshold', async () => {
    const lowFinding: AIReviewFinding = JSON.parse(VALID_FINDING_JSON);
    lowFinding.confidence = 0.4;

    const provider = new FakeAIProvider([
      { content: JSON.stringify([JSON.parse(VALID_FINDING_JSON), lowFinding]) },
    ]);
    const engine = new ReviewEngine(provider, { confidenceThreshold: 0.7 });
    const context = await makeContext([LOGIN_CHANGED_FILE]);

    const findings = await engine.review(context, []);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.ruleId).toBe('AI-TYP-001');
  });

  it('retries with a repair prompt on malformed output', async () => {
    const provider = new FakeAIProvider([
      { content: 'This is not JSON.' },
      { content: `[${VALID_FINDING_JSON}]` },
    ]);
    const engine = new ReviewEngine(provider, { maxRetries: 1 });
    const context = await makeContext([LOGIN_CHANGED_FILE]);

    const findings = await engine.review(context, []);
    expect(findings).toHaveLength(1);
  });

  it('throws AIReviewError after exhausting retries', async () => {
    const provider = new FakeAIProvider([
      { content: 'not json' },
      { content: 'still not json' },
    ]);
    const engine = new ReviewEngine(provider, { maxRetries: 1 });
    const context = await makeContext([LOGIN_CHANGED_FILE]);

    await expect(engine.review(context, [])).rejects.toThrow('AI review failed');
  });

  it('drops findings that fail schema validation', async () => {
    const provider = new FakeAIProvider([
      {
        content: JSON.stringify([
          { ...JSON.parse(VALID_FINDING_JSON), ruleId: 'bad rule id!' },
          { ...JSON.parse(VALID_FINDING_JSON), confidence: 1.5 },
        ]),
      },
    ]);
    const engine = new ReviewEngine(provider);
    const context = await makeContext([LOGIN_CHANGED_FILE]);

    const findings = await engine.review(context, []);
    expect(findings).toHaveLength(0);
  });

  it('passes analyzer findings into the prompt as evidence', async () => {
    const provider = new FakeAIProvider([{ content: '[]' }]);
    const engine = new ReviewEngine(provider);
    const context = await makeContext([LOGIN_CHANGED_FILE]);

    await engine.review(context, [
      {
        ruleId: 'SEC-SECRET-001',
        category: 'security',
        severity: 'critical',
        confidence: 0.95,
        filePath: 'src/login.ts',
        startLine: 1,
        endLine: 1,
        title: 'AWS key',
        explanation: 'test',
        evidence: 'test',
        recommendation: 'test',
      },
    ]);

    expect(provider.requests).toHaveLength(1);
    expect(provider.requests[0]?.userPrompt).toContain('SEC-SECRET-001');
    expect(provider.requests[0]?.userPrompt).toContain('AWS key');
  });
});
