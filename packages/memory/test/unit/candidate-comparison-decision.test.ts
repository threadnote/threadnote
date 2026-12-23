import {expect, layer} from '@effect/vitest';
import {BunCrypto} from '@effect/platform-bun';
import {Array as EffectArray, Effect} from 'effect';
import * as EffectString from 'effect/String';
import {
  buildCandidateReview,
  isMemoryCandidate,
  parseCandidateReview,
  type CandidateComparison,
  type SessionCloseoutInput,
} from '@threadnote/memory/candidate';
import {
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

const noAnswers: undefined = undefined;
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
        expect(decidedCandidateComparison({option, probability}, {sameTarget, similarity}).comparison).toBe(expected);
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
      const decide = (option: CandidateComparisonOption, probability: number, topic?: string) =>
        review([memory(negated, topic)], fake({option, probability}).decision);
      const decided = yield* decide('updated', 0.73);
      expect(decided.confidence).toBe(0.73);
      expect(decided.reason).toMatch(/^Local model decision \(updated, p=0\.73\): /);
      expect(decided.targetUri).toBe(memory(negated).uri);
      // A weak `same` answer is below the duplicate threshold; 0.9 is the rule confidence of a replacement.
      const weak = yield* decide('same', 0.65);
      expect(weak).toMatchObject({comparison: 'replacement', confidence: 0.9});
      expect(weak.reason).toMatch(/^Rule \(model answered same, p=0\.65 < 0\.70\): /);
      const ruled = yield* review([memory(negated)]);
      expect(ruled.confidence).toBe(0.99);
      expect(ruled.reason).toMatch(/^Rule: /);
      expect([decided.decisionSource, weak.decisionSource, ruled.decisionSource]).toEqual(['model', 'rule', 'rule']);
    }),
  );

  it.effect('accepts a candidate without a decision source and refuses an unknown one', () =>
    Effect.gen(function* () {
      const {decisionSource, ...stored} = yield* review([memory(negated)]);
      expect(decisionSource).toBe('rule');
      expect(isMemoryCandidate(stored)).toBe(true);
      expect(isMemoryCandidate({...stored, decisionSource: 'model'})).toBe(true);
      expect(isMemoryCandidate({...stored, decisionSource: 'other'})).toBe(false);
      for (const version of [1, 2]) {
        const wire = {
          auditEvents: [],
          candidates: [{...stored, decisionSource: 'other'}],
          codeCitations: [],
          createdAt: now.toISOString(),
          project: input.project,
          reviewId: 'review-0123456789abcdef',
          revision: 1,
          task: input.task,
          topic: input.topic,
          version,
        };
        expect(() => parseCandidateReview(wire)).toThrow();
        expect(parseCandidateReview({...wire, candidates: [stored]}).candidates).toEqual([stored]);
      }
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
        () => Effect.succeed(noAnswers),
        () => Effect.succeed([undefined]),
        () => Effect.succeed([]),
        () => Effect.fail('worker failed'),
      ];
      for (const each of compare) expect(yield* review(existing, {compare: each})).toEqual(ruled);
    }),
  );
});
