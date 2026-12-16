import type {
  PreparedPullRequestContext,
  PullRequestRef,
} from '../../domain/review/context.types.js';
import type { PublicationOutcome } from '../../domain/review/types.js';
import { AppError } from '../../shared/errors.js';
import type { GitHubReviewPublisher } from '../publication/github-review.publisher.js';
import type { ReviewQueueMessage } from '../webhook/ports.js';
import type { AiReviewService, ExecuteAiReviewResult } from './ai-review.service.js';
import type {
  FindingValidationService,
  ValidateAndSelectResult,
} from './finding-validation.service.js';
import type { GitHubClient } from './github.port.js';
import type {
  AnalyzeResult,
  FetchContextResult,
  PrFreshnessResult,
  PublishResult,
  ReviewPipeline,
  ValidateResult,
} from './ports.js';
import type { PrContextService } from './pr-context.service.js';

export interface DefaultReviewPipelineDeps {
  readonly githubClient: Pick<GitHubClient, 'getCurrentPullRequestHead'>;
  readonly prContextService: Pick<PrContextService, 'prepareContext'>;
  readonly aiReviewService: Pick<AiReviewService, 'execute'>;
  readonly findingValidationService: Pick<FindingValidationService, 'validateAndSelect'>;
  readonly publisher: Pick<GitHubReviewPublisher, 'publishReview'>;
}

interface PipelineAnalysisEnvelope {
  readonly context: PreparedPullRequestContext;
  readonly aiResult: ExecuteAiReviewResult;
}

interface PipelineValidatedEnvelope extends PipelineAnalysisEnvelope {
  readonly validationResult: ValidateAndSelectResult;
}

function toPullRequestRef(message: ReviewQueueMessage): PullRequestRef {
  const parts = message.repositoryFullName.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new AppError({
      code: 'PR_CONTEXT_UNAVAILABLE',
      message: 'Invalid repository full name in review queue message.',
    });
  }
  return {
    installationId: message.installationId,
    owner: parts[0],
    repo: parts[1],
    pullNumber: message.pullNumber,
  };
}

/**
 * End-to-end ReviewPipeline implementation connecting GitHub PR context collection,
 * hybrid static + AI analysis, finding validation/deduplication/resource enrichment,
 * and Check Run + Pull Request Review publication.
 */
export class DefaultReviewPipeline implements ReviewPipeline {
  private readonly githubClient: Pick<GitHubClient, 'getCurrentPullRequestHead'>;
  private readonly prContextService: Pick<PrContextService, 'prepareContext'>;
  private readonly aiReviewService: Pick<AiReviewService, 'execute'>;
  private readonly findingValidationService: Pick<FindingValidationService, 'validateAndSelect'>;
  private readonly publisher: Pick<GitHubReviewPublisher, 'publishReview'>;

  constructor(deps: DefaultReviewPipelineDeps) {
    this.githubClient = deps.githubClient;
    this.prContextService = deps.prContextService;
    this.aiReviewService = deps.aiReviewService;
    this.findingValidationService = deps.findingValidationService;
    this.publisher = deps.publisher;
  }

  readonly checkPrFreshness = async (message: ReviewQueueMessage): Promise<PrFreshnessResult> => {
    const ref = toPullRequestRef(message);
    const headState = await this.githubClient.getCurrentPullRequestHead(ref);
    return {
      fresh: headState.state === 'open' && headState.headSha === message.headSha,
      currentHeadSha: headState.headSha,
    };
  };

  readonly fetchContext = async (message: ReviewQueueMessage): Promise<FetchContextResult> => {
    const prepared = await this.prContextService.prepareContext(message);
    if (prepared.status === 'skipped') {
      return {
        status: 'skipped',
        reason: prepared.reason,
      };
    }

    return {
      status: 'ready',
      context: prepared.context,
    };
  };

  readonly analyze = async (input: {
    readonly message: ReviewQueueMessage;
    readonly context: unknown;
  }): Promise<AnalyzeResult> => {
    const context = input.context as PreparedPullRequestContext;
    const aiResult = await this.aiReviewService.execute({
      reviewId: input.message.reviewId,
      correlationId: input.message.correlationId,
      context,
    });

    const envelope: PipelineAnalysisEnvelope = { context, aiResult };
    return {
      candidateFindingsCount: aiResult.candidateFindings.length,
      analysis: envelope,
    };
  };

  readonly validate = async (input: {
    readonly message: ReviewQueueMessage;
    readonly analysis: unknown;
  }): Promise<ValidateResult> => {
    const { context, aiResult } = input.analysis as PipelineAnalysisEnvelope;
    const isPartialReview = context.isPartial || aiResult.status === 'partial';

    const validationResult = await this.findingValidationService.validateAndSelect({
      reviewId: input.message.reviewId,
      correlationId: input.message.correlationId,
      context,
      candidateFindings: aiResult.candidateFindings,
      isPartialReview,
      abstained: aiResult.abstained,
    });

    let outcome: PublicationOutcome;
    if (isPartialReview || aiResult.abstained) {
      outcome = 'PARTIAL';
    } else if (validationResult.publishedFindings.length === 0) {
      outcome = 'COMPLETED_NO_FINDINGS';
    } else {
      outcome = 'COMPLETED';
    }

    const validatedEnvelope: PipelineValidatedEnvelope = {
      context,
      aiResult,
      validationResult,
    };

    return {
      validFindingsCount: validationResult.publishedFindings.length,
      outcome,
      validatedResult: validatedEnvelope,
    };
  };

  readonly publish = async (input: {
    readonly message: ReviewQueueMessage;
    readonly validatedResult: unknown;
    readonly outcome: PublicationOutcome;
  }): Promise<PublishResult> => {
    const { context, aiResult, validationResult } =
      input.validatedResult as PipelineValidatedEnvelope;
    const ref = toPullRequestRef(input.message);

    const published = await this.publisher.publishReview({
      ref,
      headSha: input.message.headSha,
      reviewId: input.message.reviewId,
      correlationId: input.message.correlationId,
      reviewProfileVersion: input.message.reviewProfileVersion,
      context,
      aiResult,
      validationResult,
      outcome: input.outcome,
    });

    return {
      outcome: published.outcome,
      checkRunId: published.checkRunId,
      ...(published.githubReviewId !== undefined
        ? { githubReviewId: published.githubReviewId }
        : {}),
    };
  };
}
