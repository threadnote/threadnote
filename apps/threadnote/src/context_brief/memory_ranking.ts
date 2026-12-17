import {Array as EffectArray, DateTime, Effect, Option} from 'effect';
import {isReadCleanupUnconfirmed, readDeadlineRemaining, type ReadDeadline} from '@threadnote/platform/read_deadline';
import {RecallReadyReadUnavailable} from '@threadnote/recall/index';
import type {RecallEligibilityPolicy} from '@threadnote/recall/eligibility';
import {rankRecallCandidates} from '@threadnote/recall/rank';
import {applyExactMatchBoost, exactRecallTerms} from '@threadnote/recall/results';
import {readReadyRecallSections, requireRecallRefinementRead} from '@threadnote/recall/sections_read';
import {
  emptyRecallSemanticScoresResult,
  loadMcpRecallSemanticScoresResult,
  type RecallSemanticScoresResult,
} from '@threadnote/recall/semantic_scores';
import {recallScoreThresholdPolicy} from '@threadnote/recall/threshold';
import type {RuntimeConfig} from '@threadnote/workspace/config';

/**
 * Time that the ranked read keeps after the meaning scores: 1.1 s that the recall read boundary reserves for cleanup and
 * decode, and about 1 s for the read.
 */
const RANKED_READ_RESERVE_MILLISECONDS = 2_100;

/**
 * Order the memories of a brief as `recall` does: one ranker, one score threshold, one no-answer rule. Meaning scores
 * are optional. Without them the same ranker orders the matches by words, and its topical gate drops the weak ones,
 * because the answer thresholds expect a meaning score.
 */
export const rankContextBriefMemories = Effect.fn('contextBrief.rankMemories')(function* (
  config: RuntimeConfig,
  input: {
    readonly allowedUriScopes: readonly string[];
    readonly deadline?: ReadDeadline;
    readonly eligibility: RecallEligibilityPolicy;
    readonly limit: number;
    readonly project?: string;
    readonly query: string;
  },
) {
  const {allowedUriScopes, deadline, eligibility, limit, project, query} = input;
  const threshold = yield* recallScoreThresholdPolicy();
  const read = Effect.fn('contextBrief.readRankedMemories')(function* (semantic: RecallSemanticScoresResult) {
    const sections = yield* readReadyRecallSections(config, {
      allowExactRescue: threshold.source === 'default',
      allowSemanticRescue: threshold.source === 'default',
      allowedUriScopes,
      eligibility,
      exact: {limitPerTerm: 25, terms: exactRecallTerms(query), uriScopes: allowedUriScopes},
      feedbackQuery: query,
      includeInactive: false,
      limit,
      minimumScore: Number(threshold.value),
      project,
      query,
      semanticResult: Option.some(semantic),
    }).pipe(Effect.flatMap(requireRecallRefinementRead));
    const warned = (code: string) => EffectArray.some(sections.operationalWarnings, warning => warning.code === code);
    if (warned('lexical_read_budget_exhausted'))
      return yield* RecallReadyReadUnavailable.make({
        reason: 'budget-exhausted',
        message: 'The memory read budget is exhausted.',
      });
    if (warned('lexical_index_unavailable'))
      return yield* RecallReadyReadUnavailable.make({message: 'No readable memory index is available.'});
    return {sections, stale: warned('lexical_index_stale')};
  });
  // Meaning only improves the order, so its failure keeps the ranking by words.
  const optional = <A, E, R>(effect: Effect.Effect<Option.Option<A>, E, R>) =>
    Effect.catchIf(
      effect,
      error => !isReadCleanupUnconfirmed(error),
      () => Effect.succeedNone,
    );
  const score = loadMcpRecallSemanticScoresResult(config, query, limit, eligibility, allowedUriScopes);
  const [words, scored] = yield* Effect.all(
    [
      read(emptyRecallSemanticScoresResult()),
      optional(
        deadline === undefined
          ? Effect.asSome(score)
          : Effect.flatMap(readDeadlineRemaining(deadline, RANKED_READ_RESERVE_MILLISECONDS), remaining =>
              Effect.timeoutOption(score, remaining),
            ),
      ),
    ],
    {concurrency: 2},
  );
  const meaning =
    Option.isSome(scored) && Option.isSome(scored.value.result.scores)
      ? yield* optional(Effect.asSome(read(scored.value.result)))
      : Option.none();
  const matches = {consideredCandidates: words.sections.expansionCandidates.length, stale: words.stale};
  // A read whose index changed after the scoring returns without the scores.
  if (Option.isSome(meaning) && Option.isSome(meaning.value.sections.semanticResult.scores))
    return {...matches, uris: EffectArray.map(meaning.value.sections.ranked, hit => hit.uri)};
  const {exactMatches} = words.sections;
  const exactTerms = new Map(EffectArray.map(exactMatches, match => [match.uri, match.terms]));
  const byWords = rankRecallCandidates(
    query,
    EffectArray.map(words.sections.expansionCandidates, candidate => ({
      ...candidate,
      exactTerms: exactTerms.get(candidate.uri),
    })),
    {eligibility, now: yield* DateTime.nowAsDate, project},
  );
  // The topical gate also drops a note that has the searched word only in its text, so those follow the ranked ones.
  return {
    ...matches,
    uris: EffectArray.dedupe([
      ...EffectArray.map(byWords.results, result => result.candidate.uri),
      ...EffectArray.map(applyExactMatchBoost([], exactMatches), hit => hit.uri),
    ]),
  };
});
