import type {
  ReviewFindingsRecorder,
  ReviewUsageRecorder,
} from '../../adapters/persistence/dynamodb-operational-store.js';
import {
  REPO_CONFIG_FILE_PATH,
  type RepositoryConfig,
  type RepositoryConfigProvider,
  RepositoryConfigSchema,
  mergeRepositoryConfigs,
  toBudgetOverrides,
  toFileFilterOverrides,
  toPublicationPolicy,
} from '../../domain/policies/repository-config.js';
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
  readonly githubClient: Pick<GitHubClient, 'getCurrentPullRequestHead'> &
    Partial<Pick<GitHubClient, 'getFileContent'>>;
  readonly prContextService: Pick<PrContextService, 'prepareContext'>;
  readonly aiReviewService: Pick<AiReviewService, 'execute'>;
  readonly findingValidationService: Pick<FindingValidationService, 'validateAndSelect'>;
  readonly publisher: Pick<GitHubReviewPublisher, 'publishReview'> &
    Partial<Pick<GitHubReviewPublisher, 'publishInProgressCheckRun' | 'publishSkippedCheckRun'>>;
  readonly emitInProgressCheckRun?: boolean | undefined;
  readonly repositoryConfigProvider?: RepositoryConfigProvider | undefined;
  readonly usageRecorder?: ReviewUsageRecorder | undefined;
  readonly findingsRecorder?: ReviewFindingsRecorder | undefined;
}

interface PipelineContextEnvelope {
  readonly context: PreparedPullRequestContext;
  readonly repoConfig: RepositoryConfig | null;
}

interface PipelineAnalysisEnvelope {
  readonly context: PreparedPullRequestContext;
  readonly aiResult: ExecuteAiReviewResult;
  readonly repoConfig?: RepositoryConfig | null | undefined;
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
  private readonly githubClient: Pick<GitHubClient, 'getCurrentPullRequestHead'> &
    Partial<Pick<GitHubClient, 'getFileContent'>>;
  private readonly prContextService: Pick<PrContextService, 'prepareContext'>;
  private readonly aiReviewService: Pick<AiReviewService, 'execute'>;
  private readonly findingValidationService: Pick<FindingValidationService, 'validateAndSelect'>;
  private readonly publisher: Pick<GitHubReviewPublisher, 'publishReview'> &
    Partial<Pick<GitHubReviewPublisher, 'publishInProgressCheckRun' | 'publishSkippedCheckRun'>>;
  private readonly emitInProgressCheckRun: boolean;
  private readonly repositoryConfigProvider: RepositoryConfigProvider | undefined;
  private readonly usageRecorder: ReviewUsageRecorder | undefined;
  private readonly findingsRecorder: ReviewFindingsRecorder | undefined;

  constructor(deps: DefaultReviewPipelineDeps) {
    this.githubClient = deps.githubClient;
    this.prContextService = deps.prContextService;
    this.aiReviewService = deps.aiReviewService;
    this.findingValidationService = deps.findingValidationService;
    this.publisher = deps.publisher;
    this.emitInProgressCheckRun = deps.emitInProgressCheckRun ?? false;
    this.repositoryConfigProvider = deps.repositoryConfigProvider;
    this.usageRecorder = deps.usageRecorder;
    this.findingsRecorder = deps.findingsRecorder;
  }

  readonly checkPrFreshness = async (message: ReviewQueueMessage): Promise<PrFreshnessResult> => {
    const ref = toPullRequestRef(message);
    const headState = await this.githubClient.getCurrentPullRequestHead(ref);
    if (headState.state !== 'open') {
      return {
        fresh: false,
        currentHeadSha: headState.headSha,
        reason: 'closed',
      };
    }
    if (headState.headSha !== message.headSha) {
      return {
        fresh: false,
        currentHeadSha: headState.headSha,
        reason: 'sha_changed',
      };
    }
    return {
      fresh: true,
      currentHeadSha: headState.headSha,
    };
  };

  readonly fetchContext = async (message: ReviewQueueMessage): Promise<FetchContextResult> => {
    const operatorConfig = this.repositoryConfigProvider
      ? await this.repositoryConfigProvider.getRepositoryConfig(
          message.installationId,
          message.repositoryId,
        )
      : null;

    if (operatorConfig?.enabled === false) {
      return {
        status: 'skipped',
        reason: 'repository_disabled_by_config',
      };
    }

    let repoFileConfig: RepositoryConfig | null = null;
    if (this.githubClient.getFileContent && message.baseSha !== 'rerequested') {
      const ref = toPullRequestRef(message);
      try {
        const file = await this.githubClient.getFileContent({
          installationId: ref.installationId,
          owner: ref.owner,
          repo: ref.repo,
          path: REPO_CONFIG_FILE_PATH,
          // Always read from baseSha so untrusted PR branches cannot weaken review rules on themselves.
          ref: message.baseSha,
        });
        if (file?.content) {
          const parsedJson = JSON.parse(file.content) as unknown;
          const validated = RepositoryConfigSchema.safeParse(parsedJson);
          if (validated.success) {
            repoFileConfig = validated.data;
          }
        }
      } catch {
        // Missing, unreadable, or malformed base-branch config is safely ignored.
      }
    }

    const repoConfig = mergeRepositoryConfigs(operatorConfig, repoFileConfig);

    if (repoConfig?.enabled === false) {
      return {
        status: 'skipped',
        reason: 'repository_disabled_by_config',
      };
    }

    const prepared = await this.prContextService.prepareContext(message, {
      fileFilterOverrides: toFileFilterOverrides(repoConfig),
      budgetOverrides: toBudgetOverrides(repoConfig),
    });
    if (prepared.status === 'skipped') {
      return {
        status: 'skipped',
        reason: prepared.reason,
      };
    }

    const envelope: PipelineContextEnvelope = {
      context: prepared.context,
      repoConfig,
    };
    return {
      status: 'ready',
      context: envelope,
    };
  };

  readonly analyze = async (input: {
    readonly message: ReviewQueueMessage;
    readonly context: unknown;
  }): Promise<AnalyzeResult> => {
    const raw = input.context as PipelineContextEnvelope | PreparedPullRequestContext;
    const isEnvelope = 'context' in raw && 'repoConfig' in raw;
    const context = isEnvelope ? raw.context : raw;
    const repoConfig = isEnvelope ? raw.repoConfig : null;

    const aiResult = await this.aiReviewService.execute({
      reviewId: input.message.reviewId,
      correlationId: input.message.correlationId,
      context,
      ...(repoConfig?.maxContextTokens !== undefined
        ? { maxInputTokens: repoConfig.maxContextTokens }
        : {}),
    });

    if (aiResult.usage && this.usageRecorder) {
      try {
        await this.usageRecorder.recordReviewUsage({
          reviewId: input.message.reviewId,
          installationId: input.message.installationId,
          repositoryId: input.message.repositoryId,
          usage: aiResult.usage,
          recordedAt: new Date().toISOString(),
        });
      } catch {
        // Non-fatal: usage telemetry must not fail review publication.
      }
    }

    const envelope: PipelineAnalysisEnvelope = { context, aiResult, repoConfig };
    return {
      candidateFindingsCount: aiResult.candidateFindings.length,
      analysis: envelope,
      ...(aiResult.scannerDurationMs !== undefined
        ? { scannerDurationMs: aiResult.scannerDurationMs }
        : {}),
      ...(aiResult.aiDurationMs !== undefined ? { aiDurationMs: aiResult.aiDurationMs } : {}),
      promptVersion: aiResult.promptVersion,
    };
  };

  readonly validate = async (input: {
    readonly message: ReviewQueueMessage;
    readonly analysis: unknown;
  }): Promise<ValidateResult> => {
    const { context, aiResult, repoConfig } = input.analysis as PipelineAnalysisEnvelope;
    const isPartialReview = context.isPartial || aiResult.status === 'partial';

    const validationResult = await this.findingValidationService.validateAndSelect({
      reviewId: input.message.reviewId,
      correlationId: input.message.correlationId,
      context,
      candidateFindings: aiResult.candidateFindings,
      isPartialReview,
      abstained: aiResult.abstained,
      policy: toPublicationPolicy(repoConfig),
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
      publishedFindingsCount: validationResult.publishedFindings.length,
      inlineFindingsCount: validationResult.inlineFindings.length,
      suppressedFindingsCount: validationResult.suppressedFindings.length,
    };
  };

  readonly publish = async (input: {
    readonly message: ReviewQueueMessage;
    readonly validatedResult: unknown;
    readonly outcome: PublicationOutcome;
    readonly existingCheckRunId?: number | undefined;
    readonly onCheckRunCreated?: ((checkRunId: number) => Promise<void>) | undefined;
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
      ...(input.existingCheckRunId !== undefined
        ? { existingCheckRunId: input.existingCheckRunId }
        : {}),
      ...(input.onCheckRunCreated !== undefined
        ? { onCheckRunCreated: input.onCheckRunCreated }
        : {}),
    });

    if (this.findingsRecorder && validationResult.publishedFindings.length > 0) {
      try {
        await this.findingsRecorder.recordReviewFindings({
          reviewId: input.message.reviewId,
          installationId: input.message.installationId,
          repositoryId: input.message.repositoryId,
          findings: validationResult.publishedFindings,
          recordedAt: new Date().toISOString(),
        });
      } catch {
        // Non-fatal: finding metadata persistence must not fail completed review publication.
      }
    }

    return {
      outcome: published.outcome,
      checkRunId: published.checkRunId,
      ...(published.githubReviewId !== undefined
        ? { githubReviewId: published.githubReviewId }
        : {}),
    };
  };

  readonly publishInProgressCheckRun = async (input: {
    readonly message: ReviewQueueMessage;
    readonly existingCheckRunId?: number | undefined;
  }): Promise<{ readonly checkRunId: number }> => {
    if (!this.emitInProgressCheckRun || !this.publisher.publishInProgressCheckRun) {
      return { checkRunId: input.existingCheckRunId ?? 0 };
    }
    const ref = toPullRequestRef(input.message);
    return this.publisher.publishInProgressCheckRun({
      ref,
      headSha: input.message.headSha,
      ...(input.existingCheckRunId !== undefined
        ? { existingCheckRunId: input.existingCheckRunId }
        : {}),
    });
  };

  readonly publishSkippedCheckRun = async (input: {
    readonly message: ReviewQueueMessage;
    readonly reason: string;
    readonly existingCheckRunId?: number | undefined;
  }): Promise<{ readonly checkRunId: number }> => {
    if (!this.publisher.publishSkippedCheckRun) {
      return { checkRunId: input.existingCheckRunId ?? 0 };
    }
    const ref = toPullRequestRef(input.message);
    return this.publisher.publishSkippedCheckRun({
      ref,
      headSha: input.message.headSha,
      reason: input.reason,
      ...(input.existingCheckRunId !== undefined
        ? { existingCheckRunId: input.existingCheckRunId }
        : {}),
    });
  };
}
