import type {
  PreparedPullRequestContext,
  PullRequestRef,
} from '../../domain/review/context.types.js';
import type { PublicationOutcome } from '../../domain/review/types.js';
import { isAppError } from '../../shared/errors.js';
import type { Logger } from '../../shared/logger.js';
import type { ExecuteAiReviewResult } from '../review-orchestrator/ai-review.service.js';
import type { ValidateAndSelectResult } from '../review-orchestrator/finding-validation.service.js';
import type { GitHubClient } from '../review-orchestrator/github.port.js';
import {
  CHECK_RUN_NAME,
  formatCheckRunOutput,
  formatConsolidatedReviewBody,
  formatInlineCommentBody,
} from './formatters.js';

export interface GitHubReviewPublisherOptions {
  readonly githubClient: GitHubClient;
  readonly checkRunName?: string | undefined;
  readonly inlinePublicationEnabled?: boolean | undefined;
  readonly logger?: Logger | undefined;
}

export interface PublishReviewInput {
  readonly ref: PullRequestRef;
  readonly headSha: string;
  readonly reviewId: string;
  readonly correlationId: string;
  readonly reviewProfileVersion: string;
  readonly context: PreparedPullRequestContext;
  readonly aiResult: ExecuteAiReviewResult;
  readonly validationResult: ValidateAndSelectResult;
  readonly outcome: PublicationOutcome;
}

export interface PublishReviewResult {
  readonly outcome: PublicationOutcome;
  readonly checkRunId: number;
  readonly githubReviewId?: number | undefined;
  readonly inlineCommentsPublished: number;
  readonly inlineFallbackToSummary: boolean;
}

/**
 * Publishes an advisory GitHub Check Run and consolidated Pull Request Review,
 * falling back cleanly to a summary-only Check Run update if GitHub returns HTTP 422
 * for inline diff line coordinates.
 */
export class GitHubReviewPublisher {
  private readonly githubClient: GitHubClient;
  private readonly checkRunName: string;
  private readonly inlinePublicationEnabled: boolean;
  private readonly logger: Logger | undefined;

  constructor(options: GitHubReviewPublisherOptions) {
    this.githubClient = options.githubClient;
    this.checkRunName = options.checkRunName ?? CHECK_RUN_NAME;
    this.inlinePublicationEnabled = options.inlinePublicationEnabled ?? true;
    this.logger = options.logger;
  }

  async publishReview(input: PublishReviewInput): Promise<PublishReviewResult> {
    const inlineFindings = input.validationResult.inlineFindings;
    const suppressedByKillSwitch = !this.inlinePublicationEnabled && inlineFindings.length > 0;
    const initialExtraLimitations = suppressedByKillSwitch
      ? ['inline_publication_disabled_by_kill_switch']
      : undefined;

    const initialCheckOutput = formatCheckRunOutput({
      reviewProfileVersion: input.reviewProfileVersion,
      context: input.context,
      aiResult: input.aiResult,
      validationResult: input.validationResult,
      extraLimitations: initialExtraLimitations,
    });

    const initialConclusion =
      suppressedByKillSwitch && input.validationResult.checkRunConclusion === 'success'
        ? 'neutral'
        : input.validationResult.checkRunConclusion;

    const checkRun = await this.githubClient.createOrUpdateCheckRun({
      installationId: input.ref.installationId,
      owner: input.ref.owner,
      repo: input.ref.repo,
      headSha: input.headSha,
      name: this.checkRunName,
      status: 'completed',
      conclusion: initialConclusion,
      title: initialCheckOutput.title,
      summary: initialCheckOutput.summary,
      text: initialCheckOutput.text,
    });

    if (suppressedByKillSwitch) {
      this.logger?.warn('Inline PR review comments suppressed by kill switch; Check Run only', {
        review_id: input.reviewId,
        correlation_id: input.correlationId,
        check_run_id: checkRun.checkRunId,
        suppressed_inline_count: inlineFindings.length,
      });

      return {
        outcome: input.outcome === 'COMPLETED' ? 'PARTIAL' : input.outcome,
        checkRunId: checkRun.checkRunId,
        inlineCommentsPublished: 0,
        inlineFallbackToSummary: true,
      };
    }

    if (inlineFindings.length === 0) {
      this.logger?.info('Published Check Run without inline review comments', {
        review_id: input.reviewId,
        correlation_id: input.correlationId,
        check_run_id: checkRun.checkRunId,
        outcome: input.outcome,
        published_findings: input.validationResult.publishedFindings.length,
      });

      return {
        outcome: input.outcome,
        checkRunId: checkRun.checkRunId,
        inlineCommentsPublished: 0,
        inlineFallbackToSummary: false,
      };
    }

    const isPartial =
      input.context.isPartial ||
      input.aiResult.status === 'partial' ||
      input.aiResult.abstained ||
      input.outcome === 'PARTIAL';

    const reviewBody = formatConsolidatedReviewBody({
      publishedCount: input.validationResult.publishedFindings.length,
      inlineCount: inlineFindings.length,
      summaryOnlyCount: input.validationResult.summaryOnlyFindings.length,
      headSha: input.headSha,
      isPartial,
    });

    try {
      const review = await this.githubClient.createPullRequestReview({
        installationId: input.ref.installationId,
        owner: input.ref.owner,
        repo: input.ref.repo,
        pullNumber: input.ref.pullNumber,
        commitId: input.headSha,
        body: reviewBody,
        event: 'COMMENT',
        comments: inlineFindings.map((finding) => ({
          path: finding.path,
          line: finding.line_end,
          side: finding.side,
          body: formatInlineCommentBody(finding),
        })),
      });

      this.logger?.info('Published Check Run and consolidated PR review', {
        review_id: input.reviewId,
        correlation_id: input.correlationId,
        check_run_id: checkRun.checkRunId,
        github_review_id: review.reviewId,
        outcome: input.outcome,
        inline_comments_published: inlineFindings.length,
      });

      return {
        outcome: input.outcome,
        checkRunId: checkRun.checkRunId,
        githubReviewId: review.reviewId,
        inlineCommentsPublished: inlineFindings.length,
        inlineFallbackToSummary: false,
      };
    } catch (error) {
      if (isAppError(error) && error.code === 'PUBLICATION_FAILED' && error.statusCode === 422) {
        const fallbackCheckOutput = formatCheckRunOutput({
          reviewProfileVersion: input.reviewProfileVersion,
          context: input.context,
          aiResult: input.aiResult,
          validationResult: input.validationResult,
          extraLimitations: ['inline_comments_rejected_422_fallback_to_summary'],
        });

        const fallbackConclusion =
          input.validationResult.checkRunConclusion === 'success'
            ? 'neutral'
            : input.validationResult.checkRunConclusion;

        await this.githubClient.createOrUpdateCheckRun({
          installationId: input.ref.installationId,
          owner: input.ref.owner,
          repo: input.ref.repo,
          headSha: input.headSha,
          name: this.checkRunName,
          checkRunId: checkRun.checkRunId,
          status: 'completed',
          conclusion: fallbackConclusion,
          title: fallbackCheckOutput.title,
          summary: fallbackCheckOutput.summary,
          text: fallbackCheckOutput.text,
        });

        this.logger?.warn('Inline PR review comments rejected (422); updated Check Run summary', {
          review_id: input.reviewId,
          correlation_id: input.correlationId,
          check_run_id: checkRun.checkRunId,
          inline_fallback_to_summary: true,
        });

        return {
          outcome: 'PARTIAL',
          checkRunId: checkRun.checkRunId,
          inlineCommentsPublished: 0,
          inlineFallbackToSummary: true,
        };
      }

      throw error;
    }
  }
}
