import type { Finding, Severity } from '@acrb/schemas';

/**
 * Request sent to an AI provider to review a pull request.
 */
export interface AIReviewRequest {
  /** System prompt that defines the review policy and output format. */
  systemPrompt: string;
  /** User prompt containing the code context, patches, and analyzer findings. */
  userPrompt: string;
  /** Maximum tokens for the response. */
  maxTokens?: number;
  /** Sampling temperature. Lower values produce more deterministic reviews. */
  temperature?: number;
}

/**
 * Response from an AI provider.
 */
export interface AIResponse {
  /** The model-generated text, expected to be JSON. */
  content: string;
  /** Approximate token usage, when the provider reports it. */
  usage?: {
    inputTokens: number;
    outputTokens: number;
  };
}

/**
 * A replaceable AI provider. Implementations wrap a specific model vendor
 * (OpenAI, Anthropic, etc.) or return canned responses for tests.
 */
export interface AIProvider {
  /** Human-readable provider name (e.g. "openai", "anthropic"). */
  readonly name: string;
  /** Model identifier (e.g. "gpt-4o", "claude-3-5-sonnet"). */
  readonly model: string;
  /** Sends a request and returns the raw model response. */
  complete(request: AIReviewRequest): Promise<AIResponse>;
}

/**
 * Finding as the AI model is instructed to emit it. This is structurally
 * compatible with the `@acrb/schemas` Finding but uses `file` and `line`
 * instead of `filePath` and `startLine`/`endLine` to match the prompt
 * schema. The review engine validates and converts.
 */
export interface AIReviewFinding {
  /** Rule identifier; AI findings use the prefix `AI-` to distinguish from deterministic analyzers. */
  ruleId: string;
  category: Finding['category'];
  severity: Severity;
  confidence: number;
  /** Repo-relative file path. */
  file: string;
  startLine: number;
  endLine: number;
  title: string;
  explanation: string;
  evidence: string;
  recommendation: string;
  /** Recommended learning resource URL, only after the finding is established. */
  resourceUrl?: string;
}

/** Options that tune the review engine's behavior. */
export interface AIReviewOptions {
  /** Minimum confidence for a finding to be published. Defaults to 0.7. */
  confidenceThreshold?: number;
  /** Whether to allow zero-finding responses (the model can explicitly say "no findings"). */
  allowEmpty?: boolean;
  /** Maximum retries for malformed model output before giving up. Defaults to 1. */
  maxRetries?: number;
}

/** Structured error thrown when the model output cannot be parsed or validated. */
export class AIReviewError extends Error {
  constructor(
    message: string,
    public override readonly cause?: unknown,
  ) {
    super(message);
    this.name = 'AIReviewError';
  }
}
