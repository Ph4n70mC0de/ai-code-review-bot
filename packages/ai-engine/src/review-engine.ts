import type { Finding } from '@acrb/schemas';
import { parseFinding } from '@acrb/schemas';
import type { ReviewContext } from '@acrb/review-domain';
import { DEFAULT_REQUEST, buildReviewPrompt, SYSTEM_PROMPT } from './prompt.js';
import { AIReviewError } from './types.js';
import type { AIProvider, AIReviewFinding, AIReviewOptions } from './types.js';

const DEFAULT_CONFIDENCE_THRESHOLD = 0.7;
const DEFAULT_MAX_RETRIES = 1;

/**
 * AI review engine. Takes a review context and deterministic analyzer findings,
 * constructs a prompt, calls the AI provider, and returns validated findings.
 *
 * The engine does NOT merge findings with analyzer output — that is the job of
 * the policy layer (Phase 7). The engine returns only AI-generated findings,
 * each validated against the FindingSchema.
 */
export class ReviewEngine {
  readonly provider: AIProvider;
  private readonly options: Required<AIReviewOptions>;

  constructor(provider: AIProvider, options: AIReviewOptions = {}) {
    this.provider = provider;
    this.options = {
      confidenceThreshold: options.confidenceThreshold ?? DEFAULT_CONFIDENCE_THRESHOLD,
      allowEmpty: options.allowEmpty ?? true,
      maxRetries: options.maxRetries ?? DEFAULT_MAX_RETRIES,
    };
  }

  /**
   * Runs the AI review and returns validated findings. If the model produces
   * malformed output, the engine retries up to `maxRetries` times with a
   * repair instruction. If all retries fail, an AIReviewError is thrown —
   * the orchestrator decides whether to degrade to analyzer-only findings.
   */
  async review(context: ReviewContext, analyzerFindings: Finding[]): Promise<Finding[]> {
    const userPrompt = buildReviewPrompt(context, analyzerFindings);

    let lastError: unknown | undefined;

    for (let attempt = 0; attempt <= this.options.maxRetries; attempt++) {
      const prompt =
        attempt === 0
          ? userPrompt
          : `${userPrompt}\n\nYour previous response was not valid JSON. Please output ONLY a JSON array of finding objects, with no markdown fences, no prose, and no explanation. Example: [{"ruleId":"AI-1", ...}]`;

      const response = await this.provider.complete({
        systemPrompt: SYSTEM_PROMPT,
        userPrompt: prompt,
        ...DEFAULT_REQUEST,
        temperature: attempt > 0 ? 0 : DEFAULT_REQUEST.temperature,
      });

      try {
        return this.parseAndValidate(response.content, context);
      } catch (error) {
        lastError = error;
        // On retry, the repair loop gives the model a chance to fix the output.
      }
    }

    throw new AIReviewError(
      `AI review failed after ${this.options.maxRetries + 1} attempts; last error: ${
        lastError instanceof Error ? lastError.message : String(lastError)
      }`,
      lastError,
    );
  }

  /**
   * Parses the model's raw text response as a JSON array of findings and
   * validates each against FindingSchema. Filters by the confidence threshold.
   */
  private parseAndValidate(content: string, _context: ReviewContext): Finding[] {
    const findings = parseModelOutput(content);

    const validated: Finding[] = [];

    for (const raw of findings) {
      try {
        const finding = parseFinding(this.toFinding(raw));
        if (finding.confidence >= this.options.confidenceThreshold) {
          validated.push(finding);
        }
      } catch {
        // Drop malformed findings — the schema validates at the boundary.
      }
    }

    return validated;
  }

  /** Converts an AIReviewFinding to the canonical Finding shape. */
  private toFinding(ai: AIReviewFinding): Finding {
    return {
      ruleId: ai.ruleId,
      category: ai.category,
      severity: ai.severity,
      confidence: ai.confidence,
      filePath: ai.file,
      startLine: ai.startLine,
      endLine: ai.endLine,
      title: ai.title,
      explanation: ai.explanation,
      evidence: ai.evidence,
      recommendation: ai.recommendation,
      ...(ai.resourceUrl !== undefined ? { resourceUrl: ai.resourceUrl } : {}),
    };
  }
}

/**
 * Parses the model's response text into a list of raw findings. Handles:
 * - Bare JSON arrays
 * - JSON wrapped in markdown code fences
 * - Whitespace-only output (empty response → no findings)
 */
export function parseModelOutput(content: string): AIReviewFinding[] {
  const trimmed = content.trim();

  if (trimmed === '') {
    return [];
  }

  let text = trimmed;

  // Strip markdown code fences: ```json ... ``` or ``` ... ```
  const fenceMatch = text.match(/```(?:json)?\n?([\s\S]*?)\n?```/i);
  if (fenceMatch && fenceMatch[1]) {
    text = fenceMatch[1];
  } else if (trimmed.startsWith('```')) {
    text = trimmed.replace(/```[a-zA-Z]*\n?/g, '').replace(/```/g, '');
  }

  text = text.trim();

  if (text === '' || text === '[]') {
    return [];
  }

  const parsed = JSON.parse(text) as unknown;

  if (!Array.isArray(parsed)) {
    throw new Error('model output is not a JSON array');
  }

  return parsed as AIReviewFinding[];
}
