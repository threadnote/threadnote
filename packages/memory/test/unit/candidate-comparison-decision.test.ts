import {expect, layer} from '@effect/vitest';
import {BunCrypto} from '@effect/platform-bun';
import {Array as EffectArray, Effect, Fiber} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {buildCandidateReview, type CandidateComparison, type SessionCloseoutInput} from '@threadnote/memory/candidate';
import {
  CANDIDATE_COMPARISON_BACKSTOP_MILLISECONDS,
  CANDIDATE_COMPARISON_DUPLICATE_THRESHOLD,
  CandidateComparisonDecision,
  decidedCandidateComparison,
  type CandidateComparisonAnswer,
  type CandidateComparisonDecisionShape,
  type CandidateComparisonOption,
  type CandidateComparisonPair,
} from '@threadnote/memory/comparison-decision';
import type {MemoryRecord} from '@threadnote/memory/document';

const statement =
  'Release candidates are built from the main branch, verified by the signoff matrix, signed with the team key, ' +
  'published to the package registry, announced in the changelog, and retained for ninety days after publication ' +
  'so operators can roll back safely when a regression appears in production.';

const input: SessionCloseoutInput = {
  decisions: [statement],
  evidence: ['docs/releasing.md'],
  outcome: 'Release flow recorded.',
  project: 'threadnote',
  sourceAgentClient: 'codex',
  task: 'Record the release flow',
  topic: 'release-flow',
};

const memory = (body: string, topic = input.topic): MemoryRecord => ({
  body,
  content: body,
  headerTitle: 'MEMORY',
  metadata: {
    kind: 'durable',
    project: 'threadnote',
    sourceAgentClient: 'codex',
    status: 'active',
    timestamp: '2026-07-22T00:00:00.000Z',
    topic,
  },
  uri: `threadnote://user/me/memories/durable/projects/threadnote/${topic}.md`,
});

const now = new Date('2026-07-23T10:00:00.000Z');

const review = (existing: readonly MemoryRecord[], decision?: CandidateComparisonDecisionShape) => {
  const built = buildCandidateReview(input, existing, now);
  return (decision ? built.pipe(Effect.provideService(CandidateComparisonDecision, decision)) : built).pipe(
    Effect.map(result => result.candidates[0]),
  );
};

function fake(answer: CandidateComparisonAnswer) {
  const calls: (readonly CandidateComparisonPair[])[] = [];
  const decision: CandidateComparisonDecisionShape = {
    compare: pairs =>
      Effect.sync(() => {
        calls.push(pairs);
        return EffectArray.map(pairs, () => answer);
      }),
  };
  return {calls, decision};
}

const proposedText = `## Decisions\n- ${statement}`;
const negated = EffectString.replace('announced in the changelog', 'not announced in the changelog')(proposedText);

layer(BunCrypto.layer)('candidate comparison decision', it => {
  it.effect('comparison-mapping-table', () =>
    Effect.sync(() => {
      const at = CANDIDATE_COMPARISON_DUPLICATE_THRESHOLD;
      const below = at - 0.001;
      const table: readonly [boolean, number, CandidateComparisonOption, number, CandidateComparison][] = [
        [true, 0.5, 'same', at, 'duplicate'],
        [true, 0.5, 'same', below, 'replacement'],
        [true, 0.5, 'updated', at, 'replacement'],
        [true, 0.5, 'updated', below, 'replacement'],
        [true, 0.5, 'contradicts', at, 'contradiction'],
        [true, 0.5, 'contradicts', below, 'contradiction'],
        [false, 0.5, 'same', at, 'possible_duplicate'],
        [false, 0.5, 'same', below, 'new'],
        [false, 0.819, 'updated', at, 'new'],
        [false, 0.819, 'contradicts', at, 'new'],
        [false, 0.82, 'same', below, 'possible_duplicate'],
        [false, 0.82, 'updated', at, 'possible_duplicate'],
        [false, 0.82, 'contradicts', at, 'possible_duplicate'],
      ];
      for (const [sameTarget, similarity, option, probability, expected] of table) {
        expect(decidedCandidateComparison({option, probability}, {sameTarget, similarity})).toBe(expected);
      }
    }),
  );

  it.effect('comparison-negation-case', () =>
    Effect.gen(function* () {
      expect((yield* review([memory(negated)])).comparison).toBe('duplicate');
      const {calls, decision} = fake({option: 'contradicts', probability: 0.97});
      const candidate = yield* review([memory(negated)], decision);
      expect(candidate).toMatchObject({comparison: 'contradiction', recommendation: 'manual_review'});
      expect(calls).toEqual([[{proposedText, storedText: negated}]]);
    }),
  );

  it.effect('comparison-source-fields', () =>
    Effect.gen(function* () {
      const {decision} = fake({option: 'updated', probability: 0.73});
      const decided = yield* review([memory(negated)], decision);
      expect(decided.confidence).toBe(0.73);
      expect(decided.reason).toMatch(/^Local model decision: /);
      expect(decided.targetUri).toBe(memory(negated).uri);
      const ruled = yield* review([memory(negated)]);
      expect(ruled.confidence).toBe(0.99);
      expect(ruled.reason).toMatch(/^Rule: /);
    }),
  );

  it.effect('comparison-fallback: exact and unrelated texts make no call', () =>
    Effect.gen(function* () {
      const {calls, decision} = fake({option: 'contradicts', probability: 1});
      const spaced = EffectString.replaceAll(' ', '  ')(proposedText);
      expect((yield* review([memory(spaced)], decision)).comparison).toBe('duplicate');
      const other = yield* review([memory(spaced, 'other')], decision);
      expect(other).toMatchObject({comparison: 'possible_duplicate', targetUri: memory(spaced, 'other').uri});
      expect((yield* review([memory('Unrelated words about manager styling.', 'other')], decision)).comparison).toBe(
        'new',
      );
      expect(calls).toHaveLength(0);
    }),
  );

  it.effect('comparison-fallback: no answer and a failed call give the rule verdict', () =>
    Effect.gen(function* () {
      const existing = [memory('## Decisions\n- Releases are manual.')];
      const ruled = yield* review(existing);
      const compare: readonly CandidateComparisonDecisionShape['compare'][] = [
        () => Effect.void.pipe(Effect.as(undefined)),
        () => Effect.succeed([undefined]),
        () => Effect.succeed([]),
        () => Effect.fail('worker failed'),
      ];
      for (const each of compare) expect(yield* review(existing, {compare: each})).toEqual(ruled);
    }),
  );

  it.effect('comparison-fallback: a stuck call ends at the backstop', () =>
    Effect.gen(function* () {
      const existing = [memory('## Decisions\n- Releases are manual.')];
      const ruled = yield* review(existing);
      const fiber = yield* Effect.forkChild(review(existing, {compare: () => Effect.never}));
      yield* TestClock.adjust(CANDIDATE_COMPARISON_BACKSTOP_MILLISECONDS - 1);
      expect(fiber.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(1);
      expect(yield* Fiber.join(fiber)).toEqual(ruled);
    }),
  );
});
