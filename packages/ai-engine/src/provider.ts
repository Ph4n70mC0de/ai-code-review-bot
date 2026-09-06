import type { AIProvider, AIResponse, AIReviewRequest } from './types.js';

/**
 * A provider that returns pre-configured responses. Used in tests and local
 * development where no real model key is available. Records the requests
 * it receives for assertion in tests.
 */
export class FakeAIProvider implements AIProvider {
  readonly name: string;
  readonly model: string;
  readonly responses: AIResponse[];
  readonly requests: AIReviewRequest[] = [];

  constructor(responses: AIResponse[], model = 'gpt-fake', name = 'fake') {
    this.responses = responses;
    this.model = model;
    this.name = name;
  }

  async complete(request: AIReviewRequest): Promise<AIResponse> {
    this.requests.push(request);
    const response = this.responses.shift();
    if (response === undefined) {
      throw new Error('FakeAIProvider has no more pre-configured responses');
    }
    return response;
  }
}
