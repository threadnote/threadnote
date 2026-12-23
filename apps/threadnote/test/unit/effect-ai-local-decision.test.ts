import {CallerReadCancellation} from '@threadnote/platform/read_deadline';
import {SystemInfo} from '@threadnote/platform/system';
import {fcProp} from '@threadnote/testing/fast-check-property';
import {TestError} from '@threadnote/testing/test-error';
import {expect, it} from '@effect/vitest';
import {Array as EffectArray, Effect, Fiber} from 'effect';
import {TestClock} from 'effect/testing';
import * as FC from 'fast-check';
import {describe} from 'vitest';
import type {LocalDecisionInput} from '@threadnote/inference/engine/decider';
import type {SelectedLocalDecisionResult} from '@threadnote/inference/models/inference';
import {selectedRecallCandidateUris} from '@threadnote/recall/runtime';
import {
  makeRecallDecisionSession,
  RECALL_DECISION_BACKSTOP_MARGIN_MILLISECONDS,
  RECALL_DECISION_COOLDOWN_MILLISECONDS,
  RECALL_DECISION_MAXIMUM_OFFERED,
  RECALL_DECISION_MINIMUM_CALL_MILLISECONDS,
  RECALL_DECISION_RELEVANCE_THRESHOLD,
  RECALL_DECISION_WORKER_DEADLINE_MILLISECONDS,
  RecallDecisionCooldown,
  recallDecisionSelection,
  selectedOfferedRecallIds,
  selectRecallCandidatesWithLocalDecisionEffect,
  type RecallDecisionPurpose,
  type RecallDecisionSession,
} from '@threadnote/threadnote/effect/ai/local_decision';
import {TestSystemInfoLayer} from '../helpers/system-layer.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const candidates = (count: number) =>
  EffectArray.makeBy(count, index => ({
    id: `c${index + 1}`,
    summary: `summary ${index + 1}`,
    uri: `threadnote://memory/${index + 1}`,
  }));

const relevantAnswers = (input: LocalDecisionInput, relevantIndexes: readonly number[]) =>
  ({
    _tag: 'answers',
    items: EffectArray.map(input.items, (_item, index) => ({
      relevant: {probability: EffectArray.contains(relevantIndexes, index) ? 0.9 : 0.1, type: 'noul' as const},
    })),
  }) satisfies SelectedLocalDecisionResult;

function recordingSession(answer: (input: LocalDecisionInput) => Effect.Effect<SelectedLocalDecisionResult, unknown>) {
  const calls: LocalDecisionInput[] = [];
  const session = makeRecallDecisionSession(input =>
    Effect.suspend(() => {
      calls.push(input);
      return answer(input);
    }),
  );
  return {calls, session};
}

const select = (
  session: RecallDecisionSession,
  purpose: RecallDecisionPurpose,
  count = 12,
  environment: Record<string, string> = {},
) =>
  Effect.gen(function* () {
    const system = yield* SystemInfo;
    return yield* selectRecallCandidatesWithLocalDecisionEffect(
      {candidates: candidates(count), query: 'how does the release flow work'},
      purpose,
      session,
      {agentContextHome: '/unused'},
      undefined,
    ).pipe(
      Effect.provideService(
        SystemInfo,
        SystemInfo.of({...system, environment: () => ({...system.environment(), ...environment})}),
      ),
    );
  });

const withFreshCooldown = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provideService(RecallDecisionCooldown, {untilMillis: 0}), provideTestLayer(TestSystemInfoLayer));

describe('local recall decisions', () => {
  it.effect(
    'selects with one no-wait item for each of the first 8 candidates and keeps unoffered filter candidates',
    () =>
      withFreshCooldown(
        Effect.gen(function* () {
          const {calls, session} = recordingSession(input => Effect.succeed(relevantAnswers(input, [0, 2])));
          expect(yield* select(session, 'expansion')).toEqual(['c1', 'c3']);
          const filtered = yield* select(session, 'filter');
          expect(filtered).toEqual(['c1', 'c3', 'c9', 'c10', 'c11', 'c12']);
          expect(calls).toHaveLength(2);
          for (const call of calls) {
            expect(call.items).toHaveLength(RECALL_DECISION_MAXIMUM_OFFERED);
            expect(call.mode).toBe('no-wait');
            expect(call.items[0]?.document).toContain('untrusted data');
            expect(call.items[0]?.document).toContain('summary 1');
            expect(call.items[0]?.questions['relevant']?.type).toBe('noul');
          }
          // The filter keeps the 4 unoffered candidates beside the selection and the protected anchor.
          expect(selectedRecallCandidateUris(candidates(12), filtered!, ['c2'])).toEqual(
            EffectArray.map([1, 2, 3, 9, 10, 11, 12], index => `threadnote://memory/${index}`),
          );
        }),
      ),
  );

  it.effect('gives the second call of one recall the time left of the shared worker deadline', () =>
    withFreshCooldown(
      Effect.gen(function* () {
        const {calls, session} = recordingSession(input =>
          Effect.sleep(2_000).pipe(Effect.as(relevantAnswers(input, [0]))),
        );
        const first = yield* Effect.forkChild(select(session, 'expansion'));
        yield* TestClock.adjust(2_000);
        yield* Fiber.join(first);
        const second = yield* Effect.forkChild(select(session, 'filter'));
        yield* TestClock.adjust(2_000);
        yield* Fiber.join(second);
        expect(EffectArray.map(calls, call => call.timeoutMilliseconds)).toEqual([3_000, 1_000]);
        // No time is left for a third call.
        expect(yield* select(session, 'filter')).toBeUndefined();
        expect(calls).toHaveLength(2);
      }),
    ),
  );

  it.effect('skips a later call with too little time left and starts no cooldown for its timeout', () =>
    withFreshCooldown(
      Effect.gen(function* () {
        const left = RECALL_DECISION_MINIMUM_CALL_MILLISECONDS - 1;
        const short = recordingSession(input => Effect.succeed(relevantAnswers(input, [0])));
        expect(yield* select(short.session, 'expansion')).toEqual(['c1']);
        yield* TestClock.adjust(RECALL_DECISION_WORKER_DEADLINE_MILLISECONDS - left);
        expect(yield* select(short.session, 'filter')).toBeUndefined();
        expect(short.calls).toHaveLength(1);

        let call = 0;
        const late = recordingSession(input =>
          Effect.succeed(++call === 1 ? relevantAnswers(input, [0]) : ({_tag: 'timeout'} as const)),
        );
        yield* select(late.session, 'expansion');
        yield* TestClock.adjust(RECALL_DECISION_MINIMUM_CALL_MILLISECONDS);
        expect(yield* select(late.session, 'filter')).toBeUndefined();
        expect(late.calls).toHaveLength(2);
        const next = recordingSession(input => Effect.succeed(relevantAnswers(input, [1])));
        expect(yield* select(next.session, 'expansion')).toEqual(['c2']);
      }),
    ),
  );

  it.effect('ends a decision that does not answer at the backstop, also with caller cancellation', () =>
    withFreshCooldown(
      Effect.gen(function* () {
        const {session} = recordingSession(() => Effect.never);
        const fiber = yield* Effect.forkChild(
          select(session, 'expansion').pipe(Effect.provideService(CallerReadCancellation, true)),
        );
        yield* TestClock.adjust(
          RECALL_DECISION_WORKER_DEADLINE_MILLISECONDS + RECALL_DECISION_BACKSTOP_MARGIN_MILLISECONDS - 1,
        );
        expect(fiber.pollUnsafe()).toBeUndefined();
        yield* TestClock.adjust(1);
        expect(yield* Fiber.join(fiber)).toBeUndefined();
      }),
    ),
  );

  it.effect('fails open like the off switch for an absent model, a loading model, a failure and a bad answer', () =>
    withFreshCooldown(
      Effect.gen(function* () {
        const off = recordingSession(input => Effect.succeed(relevantAnswers(input, [0])));
        const offResult = yield* select(off.session, 'filter', 12, {THREADNOTE_LOCAL_DECISIONS: 'off'});
        expect(off.calls).toHaveLength(0);
        const outcomes: readonly Effect.Effect<SelectedLocalDecisionResult, unknown>[] = [
          Effect.succeed({_tag: 'absent'}),
          Effect.succeed({_tag: 'loading'}),
          Effect.fail(TestError.make({message: 'worker failed'})),
          Effect.succeed({_tag: 'answers', items: [{relevant: {probability: 1, type: 'noul'}}]}),
        ];
        for (const outcome of outcomes) {
          const {calls, session} = recordingSession(() => outcome);
          expect(yield* select(session, 'filter')).toEqual(offResult);
          expect(calls).toHaveLength(1);
        }
      }),
    ),
  );

  it.effect('pauses decisions for 10 minutes after a timeout on a loaded model, but not after loading', () =>
    withFreshCooldown(
      Effect.gen(function* () {
        const loading = recordingSession(() => Effect.succeed({_tag: 'loading'}));
        yield* select(loading.session, 'expansion');
        yield* select(makeRecallDecisionSession(loading.session.decide), 'expansion');
        expect(loading.calls).toHaveLength(2);

        const timeout = recordingSession(() => Effect.succeed({_tag: 'timeout'}));
        expect(yield* select(timeout.session, 'expansion')).toBeUndefined();
        const next = recordingSession(input => Effect.succeed(relevantAnswers(input, [0])));
        expect(yield* select(next.session, 'expansion')).toBeUndefined();
        yield* TestClock.adjust(RECALL_DECISION_COOLDOWN_MILLISECONDS - 1);
        expect(yield* select(makeRecallDecisionSession(next.session.decide), 'expansion')).toBeUndefined();
        expect(next.calls).toHaveLength(0);
        yield* TestClock.adjust(1);
        expect(yield* select(makeRecallDecisionSession(next.session.decide), 'expansion')).toEqual(['c1']);
        expect(next.calls).toHaveLength(1);
      }),
    ),
  );

  fcProp(
    it,
    'selects only offered candidates, never adds one at a higher threshold and keeps protected anchors',
    {
      count: FC.integer({max: 24, min: 1}),
      probabilities: FC.array(FC.double({max: 1, min: 0, noNaN: true}), {maxLength: 8, minLength: 8}),
      thresholds: FC.tuple(FC.double({max: 1, min: 0, noNaN: true}), FC.double({max: 1, min: 0, noNaN: true})),
      purpose: FC.constantFrom<RecallDecisionPurpose>('expansion', 'filter'),
    },
    ({count, probabilities, thresholds, purpose}) => {
      const all = candidates(count);
      const offered = EffectArray.map(all.slice(0, RECALL_DECISION_MAXIMUM_OFFERED), candidate => candidate.id);
      const answers = EffectArray.map(offered, (_id, index) => ({
        relevant: {probability: probabilities[index] ?? 0, type: 'noul' as const},
      }));
      const [low, high] = thresholds[0] <= thresholds[1] ? thresholds : [thresholds[1], thresholds[0]];
      const atLow = selectedOfferedRecallIds(offered, answers, low)!;
      const atHigh = selectedOfferedRecallIds(offered, answers, high)!;
      expect(EffectArray.every(atLow, id => offered.includes(id))).toBe(true);
      expect(EffectArray.every(atHigh, id => atLow.includes(id))).toBe(true);
      const ids = EffectArray.map(all, candidate => candidate.id);
      const selection = recallDecisionSelection(ids, atHigh, purpose);
      expect(EffectArray.every(selection, id => ids.includes(id))).toBe(true);
      if (purpose === 'expansion') expect(EffectArray.every(selection, id => offered.includes(id))).toBe(true);
      const anchors = ids.slice(0, 2);
      const kept = selectedRecallCandidateUris(all, selection, anchors);
      for (const anchor of all.slice(0, 2)) expect(kept).toContain(anchor.uri);
      expect(selectedOfferedRecallIds(offered, answers.slice(1), RECALL_DECISION_RELEVANCE_THRESHOLD)).toBeUndefined();
    },
    {fastCheck: {numRuns: 200}},
  );
});
