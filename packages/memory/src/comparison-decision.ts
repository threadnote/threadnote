import {Context, type Effect} from 'effect';
import type {CandidateComparison} from './candidate.js';

/** The minimum probability of the `same` answer that calls two texts a duplicate. */
export const CANDIDATE_COMPARISON_DUPLICATE_THRESHOLD = 0.9;
/** From this similarity, a memory with another target is a possible duplicate without a model. */
export const CANDIDATE_COMPARISON_SIMILAR_THRESHOLD = 0.82;
/** Below this similarity, a memory with another target is not compared by a model. */
export const CANDIDATE_COMPARISON_MINIMUM_SIMILARITY = 0.3;
/** Ends a comparison call that does not end. The service must have a shorter limit of its own. */
export const CANDIDATE_COMPARISON_BACKSTOP_MILLISECONDS = 10_000;

export type CandidateComparisonOption = 'contradicts' | 'same' | 'updated';

export interface CandidateComparisonPair {
  readonly proposedText: string;
  readonly storedText: string;
}

export interface CandidateComparisonAnswer {
  readonly option: CandidateComparisonOption;
  /** The probability of the selected option. */
  readonly probability: number;
}

export interface CandidateComparisonDecisionShape {
  /**
   * One call for all pairs of one review. Answers have the order of the pairs. An `undefined` answer, or an
   * `undefined` result, means that the rules decide.
   */
  readonly compare: (
    pairs: readonly CandidateComparisonPair[],
  ) => Effect.Effect<readonly (CandidateComparisonAnswer | undefined)[] | undefined, unknown>;
}

/** Optional model comparison for candidate review. Without it, the rules decide. */
export class CandidateComparisonDecision extends Context.Service<
  CandidateComparisonDecision,
  CandidateComparisonDecisionShape
>()('@threadnote/memory/comparison-decision/CandidateComparisonDecision') {}

/**
 * The fixed map from a model answer to a comparison. A memory with another target can never give `duplicate`,
 * `replacement` or `contradiction`.
 */
export function decidedCandidateComparison(
  answer: CandidateComparisonAnswer,
  stored: {readonly sameTarget: boolean; readonly similarity: number},
): CandidateComparison {
  const same = answer.option === 'same' && answer.probability >= CANDIDATE_COMPARISON_DUPLICATE_THRESHOLD;
  if (!stored.sameTarget) {
    return same || stored.similarity >= CANDIDATE_COMPARISON_SIMILAR_THRESHOLD ? 'possible_duplicate' : 'new';
  }
  if (answer.option === 'contradicts') return 'contradiction';
  return same ? 'duplicate' : 'replacement';
}
