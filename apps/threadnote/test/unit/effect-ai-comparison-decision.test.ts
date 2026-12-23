import {expect, it} from '@effect/vitest';
import {BunCrypto, BunFileSystem, BunPath} from '@effect/platform-bun';
import {Array as EffectArray, Deferred, Effect, Fiber, FileSystem, Layer} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {describe} from 'vitest';
import {
  LocalDecisionRuntime,
  type LocalDecisionRequest,
  type LocalDecisionResult,
} from '@threadnote/inference/engine/decider';
import {GenerationFailed} from '@threadnote/inference/engine/errors';
import {BUILTIN_MODEL_MANIFESTS, CORE_GENERATION_MODEL_ID} from '@threadnote/inference/models/builtin';
import {LocalModelCatalog} from '@threadnote/inference/models/catalog';
import {LocalModelStore} from '@threadnote/inference/models/store';
import {buildCandidateReview, type SessionCloseoutInput} from '@threadnote/memory/candidate';
import type {MemoryRecord} from '@threadnote/memory/document';
import {SystemInfo} from '@threadnote/platform/system';
import {
  COMPARISON_DECISION_BACKSTOP_MILLISECONDS,
  COMPARISON_DECISION_DOCUMENT_BYTE_BUDGET,
  COMPARISON_DECISION_WORKER_DEADLINE_MILLISECONDS,
  provideLocalComparisonDecision,
} from '@threadnote/threadnote/effect/ai/comparison_decision';
import {candidateReviewResult} from '@threadnote/threadnote/mcp/server/recall/candidate_review_response';
import {TestSystemInfoLayer} from '../helpers/system-layer.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const input: SessionCloseoutInput = {
  decisions: ['Publish releases from the main branch after signoff.'],
  evidence: ['docs/releasing.md'],
  outcome: 'Release flow recorded.',
  project: 'threadnote',
  sourceAgentClient: 'codex',
  task: 'Record the release flow',
  topic: 'release-flow',
};

const stored: MemoryRecord = {
  body: '## Decisions\n- Publish releases by hand from a release branch.',
  content: '',
  headerTitle: 'MEMORY',
  metadata: {
    kind: 'durable',
    project: 'threadnote',
    sourceAgentClient: 'codex',
    status: 'active',
    timestamp: '2026-07-22T00:00:00.000Z',
    topic: 'release-flow',
  },
  uri: 'threadnote://user/me/memories/durable/projects/threadnote/release-flow.md',
};

const unused = () => Effect.die('unused');

const modelLayer = (installed: boolean, onStatus: Effect.Effect<void> = Effect.void) =>
  Layer.mergeAll(
    LocalModelCatalog.layer(BUILTIN_MODEL_MANIFESTS),
    Layer.succeed(LocalModelStore, {
      install: unused,
      path: () => '/models/fake',
      remove: unused,
      status: (_home, selected) =>
        Effect.as(onStatus, {
          bytes: 0,
          installed,
          modelId: selected.id,
          partialBytes: 0,
          path: '/models/fake',
          verified: installed,
        }),
      verify: unused,
    }),
    BunFileSystem.layer,
    BunPath.layer,
    BunCrypto.layer,
  );

const now = new Date('2026-07-23T10:00:00.000Z');

const answer = (choice: string, probability = 0.8, count = 1): LocalDecisionResult => ({
  _tag: 'answers',
  items: EffectArray.makeBy(count, () => ({
    relation: {
      choice,
      probabilities: {contradicts: probability, same: probability, updated: probability},
      type: 'choice',
    },
  })),
});

interface ReviewOptions {
  readonly installed?: boolean;
  readonly environment?: Record<string, string>;
  readonly memory?: MemoryRecord;
  /** Model resolution takes this long on the test clock. */
  readonly resolveAfterMillis?: number;
  /** The fake decide ignores the request deadline. */
  readonly answerAfterMillis?: number;
  readonly result?: Effect.Effect<LocalDecisionResult, GenerationFailed>;
}

/** The model is explicitly selected; `installed` decides whether it is ready. */
const startReview = Effect.fn(function* (options: ReviewOptions = {}) {
  const calls: LocalDecisionRequest[] = [];
  const called = yield* Deferred.make<void>();
  const resolving = yield* Deferred.make<void>();
  const state = {answered: false, interrupted: false};
  const onStatus = Deferred.succeed(resolving, undefined).pipe(
    Effect.andThen(Effect.sleep(options.resolveAfterMillis ?? 0)),
  );
  const run = Effect.gen(function* () {
    const system = yield* SystemInfo;
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    yield* fs.makeDirectory(`${home}/models`);
    yield* fs.writeFileString(
      `${home}/models/selection.json`,
      `{"version":1,"roles":{"generation":"${CORE_GENERATION_MODEL_ID}"}}`,
    );
    return yield* buildCandidateReview(input, [options.memory ?? stored], now).pipe(
      provideLocalComparisonDecision(home),
      Effect.provideService(
        SystemInfo,
        SystemInfo.of({...system, environment: () => ({...system.environment(), ...options.environment})}),
      ),
    );
  }).pipe(
    Effect.provideService(LocalDecisionRuntime, {
      decide: request =>
        Effect.sync(() => calls.push(request)).pipe(
          Effect.andThen(Deferred.succeed(called, undefined)),
          Effect.andThen(Effect.sleep(options.answerAfterMillis ?? 0)),
          Effect.andThen(options.result ?? Effect.succeed(answer('contradicts'))),
          Effect.tap(() => Effect.sync(() => (state.answered = true))),
          Effect.onInterrupt(() => Effect.sync(() => (state.interrupted = true))),
        ),
    }),
    provideTestLayer(Layer.merge(TestSystemInfoLayer, modelLayer(options.installed ?? true, onStatus))),
  );
  return {
    called: Deferred.await(called),
    resolving: Deferred.await(resolving),
    calls,
    fiber: yield* Effect.forkChild(run),
    state,
  };
});

const reviewed = (options?: ReviewOptions) =>
  Effect.gen(function* () {
    const {calls, fiber} = yield* startReview(options);
    const review = yield* Fiber.join(fiber);
    return {calls, candidate: review.candidates[0], review};
  });

describe('local comparison decisions', () => {
  it.effect('comparison-mcp-wiring: asks a ready model with the worker deadline', () =>
    Effect.gen(function* () {
      const {calls, candidate} = yield* reviewed();
      expect(candidate).toMatchObject({comparison: 'contradiction', confidence: 0.8});
      expect(calls).toHaveLength(1);
      expect(calls[0]?.mode).toBe('wait');
      expect(calls[0]?.timeoutMilliseconds).toBe(COMPARISON_DECISION_WORKER_DEADLINE_MILLISECONDS);
      expect(calls[0]?.items[0]?.document).toContain('untrusted data');
      expect(calls[0]?.items[0]?.document).toContain('release branch');
    }),
  );

  it.effect('gives the worker the time that is left after model resolution', () =>
    Effect.gen(function* () {
      for (const [resolveAfterMillis, timeouts] of [
        [3_000, [COMPARISON_DECISION_WORKER_DEADLINE_MILLISECONDS - 3_000]],
        [8_600, []],
      ] as const) {
        const {calls, fiber, resolving} = yield* startReview({resolveAfterMillis});
        yield* resolving;
        yield* TestClock.adjust(resolveAfterMillis);
        const candidate = (yield* Fiber.join(fiber)).candidates[0];
        expect(EffectArray.map(calls, call => call.timeoutMilliseconds)).toEqual(timeouts);
        expect(candidate?.comparison).toBe(timeouts.length === 0 ? 'replacement' : 'contradiction');
      }
    }),
  );

  it.effect('uses a model answer just before the backstop', () =>
    Effect.gen(function* () {
      const {called, fiber} = yield* startReview({answerAfterMillis: 9_500});
      yield* called;
      yield* TestClock.adjust(9_500);
      expect((yield* Fiber.join(fiber)).candidates[0]?.comparison).toBe('contradiction');
    }),
  );

  it.effect('gives the rule verdict at the backstop and does not interrupt the request', () =>
    Effect.gen(function* () {
      const {called, fiber, state} = yield* startReview({answerAfterMillis: 15_000});
      yield* called;
      yield* TestClock.adjust(COMPARISON_DECISION_BACKSTOP_MILLISECONDS);
      expect((yield* Fiber.join(fiber)).candidates[0]?.reason).toMatch(/^Rule: /);
      yield* TestClock.adjust(5_000);
      expect(state).toEqual({answered: true, interrupted: false});
    }),
  );

  it.effect('gives the rule verdict for each unusable result', () =>
    Effect.gen(function* () {
      const results: readonly Effect.Effect<LocalDecisionResult, GenerationFailed>[] = [
        Effect.succeed({_tag: 'loading'}),
        Effect.succeed({_tag: 'timeout'}),
        Effect.fail(
          GenerationFailed.make({cause: 'test', message: 'worker failed', modelId: CORE_GENERATION_MODEL_ID}),
        ),
        Effect.succeed(answer('same', 1, 2)),
        Effect.succeed(answer('unrelated')),
      ];
      for (const result of results) {
        const {calls, candidate} = yield* reviewed({result});
        expect(candidate).toMatchObject({comparison: 'replacement', confidence: 0.9});
        expect(candidate?.reason).toMatch(/^Rule: /);
        expect(calls).toHaveLength(1);
      }
    }),
  );

  it.effect('makes no call with the off switch, an absent model, a similar other topic or a long pair', () =>
    Effect.gen(function* () {
      const similar: MemoryRecord = {
        ...stored,
        body: `## Decisions\n- ${input.decisions?.[0]} Always.`,
        metadata: {...stored.metadata, topic: 'other'},
      };
      const long = {...stored, body: EffectString.repeat(COMPARISON_DECISION_DOCUMENT_BYTE_BUDGET / 4)('<é ')};
      const table: readonly [ReviewOptions, string][] = [
        [{environment: {THREADNOTE_LOCAL_DECISIONS: 'off'}}, 'replacement'],
        [{installed: false}, 'replacement'],
        [{memory: similar}, 'possible_duplicate'],
        [{memory: long}, 'replacement'],
      ];
      for (const [options, comparison] of table) {
        const {calls, candidate} = yield* reviewed(options);
        expect(candidate?.comparison).toBe(comparison);
        expect(candidate?.reason).toMatch(/^Rule: /);
        expect(calls).toHaveLength(0);
      }
    }),
  );

  it.effect('shows a model duplicate in the review result', () =>
    Effect.gen(function* () {
      const {review} = yield* reviewed({result: Effect.succeed(answer('same', 0.97))});
      const content = candidateReviewResult(review).content[0];
      expect(content?.type === 'text' ? content.text : '').toContain('Local model decision (same, p=0.97)');
    }),
  );
});
