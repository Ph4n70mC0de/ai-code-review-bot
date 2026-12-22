import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_OPENAI_MODEL,
  OpenAIReviewProvider,
  estimateModelCostUsd,
} from '../../../../src/adapters/ai/openai-review.provider.js';
import type { ReviewAnalysisInput } from '../../../../src/application/review-orchestrator/review-provider.port.js';
import { OPENAI_REVIEW_OUTPUT_JSON_SCHEMA } from '../../../../src/schemas/ai-review.schema.js';
import { isAppError } from '../../../../src/shared/errors.js';
import { createLogger } from '../../../../src/shared/logger.js';

function createInput(overrides: Partial<ReviewAnalysisInput> = {}): ReviewAnalysisInput {
  return {
    reviewId: 'review-123',
    correlationId: 'corr-456',
    promptVersion: '1.0.0',
    systemPrompt: 'System instruction',
    userPrompt: '<untrusted_pr_data>\nconst x = eval(input);\n</untrusted_pr_data>',
    maxOutputTokens: 2000,
    ...overrides,
  };
}

function makeStructuredOutputJson(findings: unknown[] = [], abstained = false): string {
  return JSON.stringify({
    schema_version: '1.0',
    summary: abstained ? 'Abstained due to missing context.' : 'Reviewed changed files.',
    abstained,
    abstention_reason: abstained ? 'Missing type definitions.' : null,
    findings,
  });
}

function makeValidRawFindingPayload() {
  return {
    category: 'security',
    severity: 'high',
    confidence: 0.92,
    title: 'Dynamic eval usage enables code injection',
    path: 'src/eval.ts',
    line_start: 1,
    line_end: 1,
    side: 'RIGHT',
    evidence: 'const x = eval(input);',
    problem: 'User input flows into eval().',
    impact: 'Enables arbitrary JavaScript execution.',
    recommendation: 'Replace eval() with JSON.parse() or explicit dispatch.',
    code_example: null,
    cwe_id: 'CWE-95',
    owasp_reference: 'A03:2021',
    resource_ids: ['code-injection-prevention'],
    requires_human_confirmation: true,
  };
}

describe('OpenAIReviewProvider', () => {
  it('validates baseUrl protocol and computes model costs accurately', () => {
    expect(
      () =>
        new OpenAIReviewProvider({
          apiKeyProvider: { getApiKey: () => Promise.resolve('sk-test-1234567890abcdef') },
          baseUrl: 'ftp://api.example.com/v1',
        }),
    ).toThrow(/baseUrl/i);

    const cost = estimateModelCostUsd('gpt-4.1-mini', 1_000_000, 500_000);
    expect(cost).toBeCloseTo(1.2, 6);
  });

  it('calls OpenAI Responses API with structured outputs, store=false, tools=[], and logs safely', async () => {
    const logLines: string[] = [];
    const logger = createLogger({
      level: 'debug',
      sink: (line) => {
        logLines.push(line);
      },
    });

    let clock = 100;
    const fetchMock = vi.fn<typeof fetch>().mockImplementation(() => {
      clock += 250;
      return Promise.resolve(
        new Response(
          JSON.stringify({
            id: 'resp_1',
            status: 'completed',
            output_text: makeStructuredOutputJson([makeValidRawFindingPayload()]),
            usage: { input_tokens: 1200, output_tokens: 300 },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
    });

    const apiKey = 'sk-proj-secretkeyvalue1234567890';
    const provider = new OpenAIReviewProvider({
      apiKeyProvider: { getApiKey: () => Promise.resolve(apiKey) },
      fetchFn: fetchMock,
      now: () => clock,
      logger,
    });

    const result = await provider.analyze(createInput());

    expect(provider.providerName).toBe('openai');
    expect(result.abstained).toBe(false);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]?.source).toEqual(['ai']);
    expect(result.findings[0]?.cwe_id).toBe('CWE-95');
    expect(result.usage).toMatchObject({
      provider: 'openai',
      model: DEFAULT_OPENAI_MODEL,
      promptVersion: '1.0.0',
      inputTokens: 1200,
      outputTokens: 300,
      totalTokens: 1500,
      repairAttempts: 0,
      durationMs: 250,
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://api.openai.com/v1/responses');
    expect(init?.method).toBe('POST');

    const headers = new Headers(init?.headers);
    expect(headers.get('Authorization')).toBe(`Bearer ${apiKey}`);
    expect(headers.get('X-Client-Request-Id')).toBe('corr-456');

    const rawBody = typeof init?.body === 'string' ? init.body : '';
    const body = JSON.parse(rawBody) as Record<string, unknown>;
    expect(body['store']).toBe(false);
    expect(body['tools']).toEqual([]);
    expect(body['tool_choice']).toBe('none');
    expect(body['text']).toEqual({
      format: {
        type: 'json_schema',
        name: 'pr_code_review_output',
        strict: true,
        schema: OPENAI_REVIEW_OUTPUT_JSON_SCHEMA,
      },
    });

    const combinedLogs = logLines.join('\n');
    expect(combinedLogs).not.toContain(apiKey);
    expect(combinedLogs).not.toContain('eval(input)');
    expect(combinedLogs).not.toContain('System instruction');
  });

  it('handles model refusals cleanly by returning an abstained result', async () => {
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'resp_refusal',
          status: 'completed',
          output: [
            {
              type: 'message',
              content: [
                { type: 'refusal', refusal: 'Cannot evaluate potentially malicious code.' },
              ],
            },
          ],
          usage: { input_tokens: 400, output_tokens: 20 },
        }),
        { status: 200 },
      ),
    );

    const provider = new OpenAIReviewProvider({
      apiKeyProvider: { getApiKey: () => Promise.resolve('sk-test-1234567890abcdef') },
      fetchFn: fetchMock,
    });

    const result = await provider.analyze(createInput());
    expect(result.abstained).toBe(true);
    expect(result.findings).toEqual([]);
    expect(result.refusalReason).toContain('Cannot evaluate');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('performs one bounded repair attempt when initial output fails JSON/schema validation, and fails safely if still invalid', async () => {
    const fetchMock = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'resp_bad_1',
            status: 'completed',
            output_text: '{"schema_version":"1.0","summary":"oops"}',
            usage: { input_tokens: 500, output_tokens: 40 },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            id: 'resp_repaired',
            status: 'completed',
            output_text: makeStructuredOutputJson([]),
            usage: { input_tokens: 300, output_tokens: 50 },
          }),
          { status: 200 },
        ),
      );

    const provider = new OpenAIReviewProvider({
      apiKeyProvider: { getApiKey: () => Promise.resolve('sk-test-1234567890abcdef') },
      fetchFn: fetchMock,
      maxRepairAttempts: 1,
    });

    const repaired = await provider.analyze(createInput());
    expect(repaired.usage.repairAttempts).toBe(1);
    expect(repaired.usage.inputTokens).toBe(800);
    expect(repaired.usage.outputTokens).toBe(90);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    const alwaysBadFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(
        JSON.stringify({
          id: 'resp_incomplete',
          status: 'incomplete',
          output_text: '{not valid json',
          usage: { input_tokens: 200, output_tokens: 10 },
        }),
        { status: 200 },
      ),
    );

    const failingProvider = new OpenAIReviewProvider({
      apiKeyProvider: { getApiKey: () => Promise.resolve('sk-test-1234567890abcdef') },
      fetchFn: alwaysBadFetch,
      maxRepairAttempts: 1,
    });

    await expect(failingProvider.analyze(createInput())).rejects.toMatchObject({
      code: 'AI_OUTPUT_INVALID',
    });
    expect(alwaysBadFetch).toHaveBeenCalledTimes(2);
  });

  it('maps HTTP 429, 5xx, timeout/network, and 401/403 responses to stable AppError classifications', async () => {
    const rateLimitedFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'rate limit' } }), {
        status: 429,
        headers: { 'retry-after': '17' },
      }),
    );

    const provider429 = new OpenAIReviewProvider({
      apiKeyProvider: { getApiKey: () => Promise.resolve('sk-test-1234567890abcdef') },
      fetchFn: rateLimitedFetch,
    });

    let err429: unknown;
    try {
      await provider429.analyze(createInput());
    } catch (error) {
      err429 = error;
    }
    expect(isAppError(err429)).toBe(true);
    if (isAppError(err429)) {
      expect(err429.code).toBe('AI_PROVIDER_RATE_LIMITED');
      expect(err429.retryAfterSeconds).toBe(17);
    }

    const serverErrFetch = vi
      .fn<typeof fetch>()
      .mockResolvedValue(new Response('service unavailable', { status: 503 }));
    const provider503 = new OpenAIReviewProvider({
      apiKeyProvider: { getApiKey: () => Promise.resolve('sk-test-1234567890abcdef') },
      fetchFn: serverErrFetch,
    });
    await expect(provider503.analyze(createInput())).rejects.toMatchObject({
      code: 'AI_PROVIDER_UNAVAILABLE',
      retryClass: 'retryable',
    });

    const timeoutFetch = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new DOMException('Aborted', 'TimeoutError'));
    const providerTimeout = new OpenAIReviewProvider({
      apiKeyProvider: { getApiKey: () => Promise.resolve('sk-test-1234567890abcdef') },
      fetchFn: timeoutFetch,
    });
    await expect(providerTimeout.analyze(createInput())).rejects.toMatchObject({
      code: 'AI_PROVIDER_UNAVAILABLE',
      retryClass: 'retryable',
    });

    const authErrFetch = vi.fn<typeof fetch>().mockResolvedValue(
      new Response(JSON.stringify({ error: { message: 'Invalid API key sk-proj-leak' } }), {
        status: 401,
      }),
    );
    const provider401 = new OpenAIReviewProvider({
      apiKeyProvider: { getApiKey: () => Promise.resolve('sk-proj-leak') },
      fetchFn: authErrFetch,
    });
    await expect(provider401.analyze(createInput())).rejects.toMatchObject({
      code: 'AI_PROVIDER_UNAVAILABLE',
      retryClass: 'permanent',
    });
  });
});
