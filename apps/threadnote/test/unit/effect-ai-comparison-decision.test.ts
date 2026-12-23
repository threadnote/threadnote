import {expect, it} from '@effect/vitest';
import {BunCrypto, BunFileSystem, BunPath} from '@effect/platform-bun';
import {Array as EffectArray, Effect, Fiber, FileSystem, Layer} from 'effect';
import {TestClock} from 'effect/testing';
import {describe} from 'vitest';
import {LocalDecisionRuntime, type LocalDecisionRequest} from '@threadnote/inference/engine/decider';
import {BUILTIN_MODEL_MANIFESTS, CORE_GENERATION_MODEL_ID} from '@threadnote/inference/models/builtin';
import {LocalModelCatalog} from '@threadnote/inference/models/catalog';
import {LocalModelStore} from '@threadnote/inference/models/store';
import {buildCandidateReview, type SessionCloseoutInput} from '@threadnote/memory/candidate';
import type {MemoryRecord} from '@threadnote/memory/document';
import {SystemInfo} from '@threadnote/platform/system';
import {
  COMPARISON_DECISION_WORKER_DEADLINE_MILLISECONDS,
  provideLocalComparisonDecision,
} from '@threadnote/threadnote/effect/ai/comparison_decision';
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

const modelLayer = (installed: boolean) =>
  Layer.mergeAll(
    LocalModelCatalog.layer(BUILTIN_MODEL_MANIFESTS),
    Layer.succeed(LocalModelStore, {
      install: unused,
      path: () => '/models/fake',
      remove: unused,
      status: (_home, selected) =>
        Effect.succeed({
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

/** The model is explicitly selected; `installed` decides whether it is ready. */
const review = (options: {
  readonly installed?: boolean;
  readonly loadMillis?: number;
  readonly environment?: Record<string, string>;
}) => {
  const calls: LocalDecisionRequest[] = [];
  const run = Effect.gen(function* () {
    const system = yield* SystemInfo;
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped();
    yield* fs.makeDirectory(`${home}/models`);
    yield* fs.writeFileString(
      `${home}/models/selection.json`,
      `{"version":1,"roles":{"generation":"${CORE_GENERATION_MODEL_ID}"}}`,
    );
    const built = yield* buildCandidateReview(input, [stored], now).pipe(
      provideLocalComparisonDecision(home),
      Effect.provideService(
        SystemInfo,
        SystemInfo.of({...system, environment: () => ({...system.environment(), ...options.environment})}),
      ),
      Effect.forkChild,
    );
    // Real file reads of model resolution complete before the test clock moves.
    yield* TestClock.withLive(Effect.sleep(50));
    yield* TestClock.adjust(options.loadMillis ?? 0);
    return (yield* Fiber.join(built)).candidates[0];
  }).pipe(
    Effect.provideService(LocalDecisionRuntime, {
      decide: request =>
        Effect.sync(() => calls.push(request)).pipe(
          Effect.andThen(Effect.sleep(options.loadMillis ?? 0)),
          Effect.as({
            _tag: 'answers' as const,
            items: EffectArray.map(request.items, () => ({
              relation: {
                choice: 'contradicts',
                probabilities: {contradicts: 0.8, same: 0.1, updated: 0.1},
                type: 'choice' as const,
              },
            })),
          }),
        ),
    }),
    provideTestLayer(Layer.merge(TestSystemInfoLayer, modelLayer(options.installed ?? true))),
  );
  return {calls, run};
};

describe('local comparison decisions', () => {
  it.effect('comparison-mcp-wiring: waits for a ready model, also while it loads', () =>
    Effect.gen(function* () {
      for (const loadMillis of [0, 6_000]) {
        const {calls, run} = review({loadMillis});
        expect(yield* run).toMatchObject({comparison: 'contradiction', confidence: 0.8});
        expect(calls).toHaveLength(1);
        expect(calls[0]?.mode).toBe('wait');
        expect(calls[0]?.timeoutMilliseconds).toBe(COMPARISON_DECISION_WORKER_DEADLINE_MILLISECONDS);
        expect(calls[0]?.items[0]?.document).toContain('untrusted data');
        expect(calls[0]?.items[0]?.document).toContain('release branch');
      }
    }),
  );

  it.effect('comparison-mcp-wiring: the off switch and an absent model give the rule verdict without a call', () =>
    Effect.gen(function* () {
      for (const options of [{environment: {THREADNOTE_LOCAL_DECISIONS: 'off'}}, {installed: false}]) {
        const {calls, run} = review(options);
        const candidate = yield* run;
        expect(candidate.comparison).toBe('replacement');
        expect(candidate.reason).toMatch(/^Rule: /);
        expect(calls).toHaveLength(0);
      }
    }),
  );
});
