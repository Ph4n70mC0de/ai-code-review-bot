import type { CandidateFinding } from '../../domain/finding/types.js';
import type { LearningResource } from '../../schemas/learning-resource.schema.js';
import type { SupportedLanguage } from '../../shared/config.js';

export type { LearningResource };

export interface ResourceMatchInput {
  readonly finding: CandidateFinding;
  readonly language?: SupportedLanguage | undefined;
  readonly maxResources?: number | undefined;
}

export interface LearningResourceCatalogue {
  readonly catalogueVersion: string;
  readonly findForFinding: (input: ResourceMatchInput) => Promise<readonly LearningResource[]>;
}
