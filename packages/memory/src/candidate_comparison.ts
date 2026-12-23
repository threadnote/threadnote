import {Array as EffectArray, Effect} from 'effect';
import * as Effect2 from 'effect';
import * as EffectString from 'effect/String';
import type {MemoryRecord} from '@threadnote/memory/document';
import {
  CANDIDATE_COMPARISON_BACKSTOP_MILLISECONDS,
  CANDIDATE_COMPARISON_MINIMUM_SIMILARITY,
  CANDIDATE_COMPARISON_SIMILAR_THRESHOLD,
  type CandidateComparisonAnswer,
  type CandidateComparisonDecisionShape,
  type CandidateComparisonPair,
} from '@threadnote/memory/comparison-decision';
import type {CandidateComparison, CandidateDraft, MemoryCandidate, SessionCloseoutInput} from './candidate.js';

interface ComparisonPlan {
  readonly draft: CandidateDraft;
  readonly mostSimilar: {readonly record: MemoryRecord; readonly similarity: number} | undefined;
  readonly sameTarget: MemoryRecord | undefined;
  readonly ruled: CandidateComparison;
  /** The texts for the model, when the model can change the comparison. */
  readonly pair?: CandidateComparisonPair;
}

export interface Comparison extends ComparisonPlan {
  readonly answer?: CandidateComparisonAnswer;
}

export function planComparison(
  input: SessionCloseoutInput,
  draft: CandidateDraft,
  existing: readonly MemoryRecord[],
  withDecision: boolean,
): ComparisonPlan {
  const sameTarget = EffectArray.filter(
    existing,
    (record, __effectArrayIndex) =>
      __effectArrayIndex in existing &&
      record.metadata.kind === draft.kind &&
      (draft.kind === 'preference' || record.metadata.project === input.project) &&
      record.metadata.topic === input.topic,
  ).sort((left, right) =>
    Effect2.pipe(right.metadata.timestamp, EffectString.localeCompare(left.metadata.timestamp)),
  )[0];
  const mostSimilar = bestSimilarRecord(draft.proposedText, existing, input.project, draft.kind);
  const plan = {draft, mostSimilar, sameTarget};
  const ruled = classifyComparison(draft.proposedText, sameTarget, mostSimilar);
  const stored = sameTarget ?? mostSimilar?.record;
  if (!withDecision || !stored) return {...plan, ruled};
  if (normalizedText(draft.proposedText) === normalizedText(stored.body)) {
    return {...plan, ruled: sameTarget ? 'duplicate' : 'possible_duplicate'};
  }
  const similarity = mostSimilar?.similarity ?? 0;
  // For another target, a very similar text is a possible duplicate for each model answer.
  const modelCanDecide =
    sameTarget !== undefined ||
    (similarity >= CANDIDATE_COMPARISON_MINIMUM_SIMILARITY && similarity < CANDIDATE_COMPARISON_SIMILAR_THRESHOLD);
  return modelCanDecide
    ? {...plan, pair: {proposedText: draft.proposedText, storedText: stored.body}, ruled}
    : {...plan, ruled};
}

/** One call for all pairs, so the drafts of one review share one time limit. */
export const decideComparisons = Effect.fn('candidate.decideComparisons')(function* (
  plans: readonly ComparisonPlan[],
  decision: CandidateComparisonDecisionShape | undefined,
) {
  const asked = EffectArray.filter(plans, plan => plan.pair !== undefined);
  const ruledOnly: readonly Comparison[] = plans;
  if (!decision || asked.length === 0) return ruledOnly;
  const answers = yield* decision.compare(EffectArray.flatMap(asked, plan => (plan.pair ? [plan.pair] : []))).pipe(
    Effect.timeoutOrElse({
      duration: CANDIDATE_COMPARISON_BACKSTOP_MILLISECONDS,
      orElse: () => Effect.void,
    }),
    Effect.orElseSucceed(() => undefined),
  );
  if (answers?.length !== asked.length) return ruledOnly;
  return EffectArray.map(plans, (plan): Comparison => {
    const answer = plan.pair ? answers[asked.indexOf(plan)] : undefined;
    return answer ? {...plan, answer} : plan;
  });
});

function classifyComparison(
  proposedText: string,
  sameTarget: MemoryRecord | undefined,
  mostSimilar: {readonly record: MemoryRecord; readonly similarity: number} | undefined,
): CandidateComparison {
  if (sameTarget) {
    if (textSimilarity(proposedText, sameTarget.body) >= 0.92) {
      return 'duplicate';
    }
    return looksContradictory(proposedText, sameTarget.body) ? 'contradiction' : 'replacement';
  }
  if (mostSimilar && mostSimilar.similarity >= CANDIDATE_COMPARISON_SIMILAR_THRESHOLD) {
    return 'possible_duplicate';
  }
  return 'new';
}

function bestSimilarRecord(
  proposedText: string,
  existing: readonly MemoryRecord[],
  project: string,
  kind: MemoryCandidate['kind'],
): {readonly record: MemoryRecord; readonly similarity: number} | undefined {
  return EffectArray.map(
    EffectArray.filter(
      existing,
      (record, __effectArrayIndex) =>
        __effectArrayIndex in existing &&
        record.metadata.kind === kind &&
        (kind === 'preference' || record.metadata.project === project),
    ),
    record => ({record, similarity: textSimilarity(proposedText, record.body)}),
  ).sort((left, right) => right.similarity - left.similarity)[0];
}

function textSimilarity(left: string, right: string): number {
  const leftTokens = new Set(tokens(left));
  const rightTokens = new Set(tokens(right));
  if (leftTokens.size === 0 || rightTokens.size === 0) {
    return 0;
  }
  const intersection = EffectArray.filter([...leftTokens], token => rightTokens.has(token)).length;
  const union = new Set([...leftTokens, ...rightTokens]).size;
  return intersection / union;
}

function looksContradictory(left: string, right: string): boolean {
  const negative = /\b(?:cannot|disabled|doesn't|do not|must not|never|no|not)\b/i;
  const leftNegative = negative.test(left);
  const rightNegative = negative.test(right);
  if (leftNegative === rightNegative) {
    return false;
  }
  const withoutNegation = (value: string) =>
    Effect2.pipe(value, EffectString.replace(/\b(?:cannot|disabled|doesn't|do not|must not|never|no|not)\b/gi, ''));
  return textSimilarity(withoutNegation(left), withoutNegation(right)) >= 0.55;
}

function normalizedText(text: string): string {
  return Effect2.pipe(text, EffectString.replace(/\s+/g, ' '), EffectString.trim);
}

export function ruleConfidence(comparison: CandidateComparison): number {
  return comparison === 'duplicate' ? 0.99 : comparison === 'replacement' ? 0.9 : comparison === 'new' ? 0.82 : 0.65;
}

export function comparisonReason(comparison: CandidateComparison): string {
  switch (comparison) {
    case 'duplicate':
      return 'An active memory already contains substantially the same information.';
    case 'replacement':
      return 'An active memory has the same stable project, topic, and kind; replace it to keep one current fact.';
    case 'contradiction':
      return 'The candidate may contradict the active memory for the same stable project and topic.';
    case 'possible_duplicate':
      return 'A similar active memory exists under another topic; review before creating another copy.';
    case 'new':
      return 'No active memory with the same stable identity or substantially similar content was found.';
  }
}

function tokens(value: string): readonly string[] {
  return EffectArray.map(
    [...Effect2.pipe(value, EffectString.toLowerCase, EffectString.matchAll(/[a-z0-9][a-z0-9_.-]{2,}/g))],
    match => match[0],
  );
}
