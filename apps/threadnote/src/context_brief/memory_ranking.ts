import {Array as EffectArray, Effect, Option} from 'effect';
import {isReadCleanupUnconfirmed, withinReadDeadline, type ReadDeadline} from '@threadnote/platform/read_deadline';
import {RecallReadyReadUnavailable} from '@threadnote/recall/index';
import type {RecallEligibilityPolicy} from '@threadnote/recall/eligibility';
import {exactRecallTerms} from '@threadnote/recall/results';
import {readSupersededRecallMemoryIds} from '@threadnote/recall/runtime';
import {readReadyRecallSections, requireRecallRefinementRead} from '@threadnote/recall/sections_read';
import {
  emptyRecallSemanticScoresResult,
  loadMcpRecallSemanticScoresResult,
  type RecallSemanticScoresResult,
} from '@threadnote/recall/semantic_scores';
import {handoffFitsResumeTask, recallResumeWords} from '@threadnote/recall/task_words';
import {recallScoreThresholdPolicy} from '@threadnote/recall/threshold';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import * as EffectString from 'effect/String';

/** Time that the recall read boundary reserves for cleanup and decode. */
const READ_CLEANUP_RESERVE_MILLISECONDS = 1_100;
/** Time that the ranked read keeps after the meaning scores: the cleanup reserve and about 1 s for the read. */
const RANKED_READ_RESERVE_MILLISECONDS = READ_CLEANUP_RESERVE_MILLISECONDS + 1_000;

/**
 * Order the memories of a brief as `recall` does: one ranked read. Meaning scores are optional. Without them the same
 * ranker orders the matches by words, and only its topical gate drops the weak ones.
 */
export const rankContextBriefMemories = Effect.fn('contextBrief.rankMemories')(function* (
  config: RuntimeConfig,
  input: {
    readonly allowedUriScopes: readonly string[];
    /** Bounds the ranking by meaning only. The caller bounds the ranking by words, which a brief needs. */
    readonly deadline?: ReadDeadline;
    readonly eligibility: RecallEligibilityPolicy;
    readonly limit: number;
    readonly project?: string;
    /**
     * A resume task is often vague, so the active handoffs that share a word with it follow the ranked memories. When
     * the task names some of them, only those follow.
     */
    readonly resume?: boolean;
    readonly query: string;
  },
) {
  const {allowedUriScopes, deadline, eligibility, limit, project, query} = input;
  const threshold = yield* recallScoreThresholdPolicy();
  const read = Effect.fn('contextBrief.readRankedMemories')(function* (semantic: RecallSemanticScoresResult) {
    const byWords = Option.isNone(semantic.scores);
    const sections = yield* readReadyRecallSections(config, {
      allowExactRescue: threshold.source === 'default',
      allowSemanticRescue: threshold.source === 'default',
      allowedUriScopes,
      eligibility,
      exact: {limitPerTerm: 25, terms: exactRecallTerms(query), uriScopes: allowedUriScopes},
      feedbackQuery: query,
      includeInactive: false,
      limit,
      minimumScore: byWords ? 0 : Number(threshold.value),
      project,
      query,
      semanticResult: Option.some(semantic),
      wordsOnly: byWords,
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
  const optional = <A, E, R>(effect: Effect.Effect<A, E, R>, reserveMilliseconds: number) =>
    Effect.catchIf(
      Effect.asSome(
        deadline === undefined ? effect : withinReadDeadline(earlier(deadline, reserveMilliseconds), effect),
      ),
      error => !isReadCleanupUnconfirmed(error),
      () => Effect.succeedNone,
    );
  const score = loadMcpRecallSemanticScoresResult(config, query, limit, eligibility, allowedUriScopes);
  const [words, scored] = yield* Effect.all(
    [read(emptyRecallSemanticScoresResult()), optional(score, RANKED_READ_RESERVE_MILLISECONDS)],
    {concurrency: 2},
  );
  const meaning =
    Option.isSome(scored) && Option.isSome(scored.value.result.scores)
      ? yield* optional(read(scored.value.result), READ_CLEANUP_RESERVE_MILLISECONDS)
      : Option.none();
  // A read whose index changed after the scoring returns without the scores.
  const {sections} =
    Option.isSome(meaning) && Option.isSome(meaning.value.sections.semanticResult.scores) ? meaning.value : words;
  const ranked = EffectArray.map(sections.ranked, hit => hit.uri);
  const active =
    input.resume === true
      ? EffectArray.filter(words.sections.expansionCandidates, candidate => candidate.kind === 'handoff')
      : [];
  // The ranked memories are current already.
  const replaced = yield* readSupersededRecallMemoryIds(config, active, {allowedUriScopes, eligibility});
  const handoffs = EffectArray.filter(active, ({memoryId}) => !replaced.has(memoryId ?? ''));
  const fitting = EffectArray.filter(handoffs, handoff => handoffFitsResumeTask(query, handoff));
  const fitsByMeaning =
    sections !== words.sections &&
    recallResumeWords(query, project).length > 0 &&
    EffectArray.some(ranked, EffectString.includes('/memories/handoffs/'));
  return {
    consideredCandidates: words.sections.expansionCandidates.length,
    /** What of a resume task chooses a handoff. */
    handoffFits: fitting.length > 0 ? ('by-words' as const) : fitsByMeaning ? ('by-meaning' as const) : undefined,
    stale: words.stale,
    wordsOnly: Option.isNone(sections.semanticResult.scores),
    uris: [...ranked, ...EffectArray.map(fitting.length > 0 ? fitting : handoffs, handoff => handoff.uri)],
  };
});

const earlier = ({expiresAtNanos}: ReadDeadline, milliseconds: number): ReadDeadline =>
  Object.freeze({expiresAtNanos: expiresAtNanos - BigInt(milliseconds) * 1_000_000n});
