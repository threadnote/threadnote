import {Context, type Effect} from 'effect';
import type {CandidateComparison} from './candidate.js';

/** The minimum probability of the `same` answer that calls two texts a duplicate. */
export const CANDIDATE_COMPARISON_DUPLICATE_THRESHOLD = 0.9;
/** From this similarity, a memory with another target is a possible duplicate without a model. */
export const CANDIDATE_COMPARISON_SIMILAR_THRESHOLD = 0.82;
/** Starts the reason of each candidate whose comparison followed the model answer. */
export const CANDIDATE_MODEL_REASON_PREFIX = 'Local model decision';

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

/**
 * Optional model comparison for candidate review. Without it, the rules decide. Provide it only around one review,
 * never in a shared layer, because each review that sees it uses it. The service must end each call itself.
 */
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

/**
 * The source part of a candidate reason. A comparison that the model answer alone does not give is rule-decided,
 * with the answer noted.
 */
export function candidateComparisonSource(
  answer: CandidateComparisonAnswer | undefined,
  comparison: CandidateComparison,
): {readonly label: string; readonly followsModel: boolean} {
  if (!answer) return {followsModel: false, label: 'Rule'};
  const noted = `${answer.option}, p=${answer.probability.toFixed(2)}`;
  const weakSame = answer.option === 'same' && answer.probability < CANDIDATE_COMPARISON_DUPLICATE_THRESHOLD;
  if (!weakSame && comparison !== 'new') {
    return {followsModel: true, label: `${CANDIDATE_MODEL_REASON_PREFIX} (${noted})`};
  }
  const threshold = weakSame ? ` < ${CANDIDATE_COMPARISON_DUPLICATE_THRESHOLD.toFixed(2)}` : '';
  return {followsModel: false, label: `Rule (model answered ${noted}${threshold})`};
}
