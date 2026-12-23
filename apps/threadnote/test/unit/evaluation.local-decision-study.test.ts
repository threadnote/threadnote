import {expect, it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Option, Path} from 'effect';
import {TestClock} from 'effect/testing';
import {LocalDecisionRuntime} from '@threadnote/inference/engine/decider';
import {BUILTIN_MODEL_MANIFESTS, CORE_GENERATION_MODEL_ID} from '@threadnote/inference/models/builtin';
import {SystemInfo} from '@threadnote/platform/system';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {
  collectStudyEnvironment,
  recallFixtureHash,
  runRecallArm,
  type StudyArm,
} from '@threadnote/threadnote/evaluation/local-decision-study';
import type {RecallEvaluationFixtureV2} from '@threadnote/threadnote/evaluation/recall';
import {provideTestLayer} from '../helpers/effect-layer.js';

const document = (slug: string, text: string, project = 'orchard') => ({
  fields: {project, title: slug, topic: slug},
  language: 'en',
  provenance: 'synthetic smoke',
  reviewed: true,
  status: 'active' as const,
  text,
  uri: `threadnote://resources/repos/${project}/smoke/${slug}.md`,
});

const fixture: RecallEvaluationFixtureV2 = {
  documents: [
    document('cache-eviction', 'Cached build artifacts are evicted after seven days of no use.'),
    document('cache-size', 'The artifact cache keeps at most forty gigabytes on each runner.'),
    document('lint-policy', 'Lint runs before each commit with the strict configuration.'),
    document('cache-eviction-other', 'Cached images are evicted at once in this project.', 'grove'),
  ],
  metadata: {
    createdAt: '2026-12-23T00:00:00.000Z',
    description: 'Study setup smoke fixture.',
    name: 'local-decision-study-smoke',
    provenance: 'synthetic',
    reviewed: true,
  },
  queries: [
    {
      category: 'semantic',
      expectedAnswerability: 'answerable',
      expectedStages: ['lexical'],
      id: 'smoke-weak',
      language: 'en',
      project: 'orchard',
      provenance: 'synthetic smoke',
      query: 'when does the cache drop old artifacts',
      relevance: {'threadnote://resources/repos/orchard/smoke/cache-eviction.md': 3},
    },
  ],
  version: 2,
};

/** A fake model directory: the selection and an empty generation file, so the product sees an installed model. */
const fakeModels = Effect.fn(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const found = EffectArray.findFirst(BUILTIN_MODEL_MANIFESTS, candidate => candidate.id === CORE_GENERATION_MODEL_ID);
  if (Option.isNone(found)) return yield* Effect.die('no core generation manifest');
  const manifest = found.value;
  const directory = path.join(root, 'generation', manifest.id);
  yield* fs.makeDirectory(directory, {recursive: true});
  yield* fs.writeFileString(path.join(directory, `${manifest.sha256}.gguf`), '');
  yield* fs.writeFileString(
    path.join(root, 'selection.json'),
    JSON.stringify({roles: {generation: manifest.id}, version: 1}),
  );
});

effectIt.effect(
  'study-setup-smoke: both recall arms report metrics and the on arm records a decision call',
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const models = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-study-smoke-models-'});
      yield* fakeModels(models);
      const system = yield* SystemInfo;
      const runArm = (arm: StudyArm) =>
        Effect.gen(function* () {
          const {THREADNOTE_LOCAL_DECISIONS: _ignored, ...environment} = system.environment();
          return yield* runRecallArm({
            arm,
            callTimeoutMilliseconds: 20_000,
            environment: yield* collectStudyEnvironment(process.cwd()),
            fixture,
            fixtureHash: recallFixtureHash(fixture),
            modelsSource: models,
            requiredRoles: ['generation'],
            runDeadlineMilliseconds: 60_000,
            semanticWaitMilliseconds: 0,
            set: 'development',
            warmupMilliseconds: 2_000,
          }).pipe(
            Effect.scoped,
            Effect.provideService(
              SystemInfo,
              SystemInfo.of({
                ...system,
                environment: () => ({
                  ...environment,
                  THREADNOTE_MODEL_SETUP: 'off',
                  ...(arm === 'off' ? {THREADNOTE_LOCAL_DECISIONS: 'off'} : {}),
                }),
              }),
            ),
          );
        });
      const off = yield* runArm('off');
      const on = yield* runArm('on');
      expect(off.result.metrics.queryCount).toBe(1);
      expect(on.result.metrics.queryCount).toBe(1);
      expect(off.queries[0]?.decisionCalls).toEqual([]);
      const onQuery = on.queries[0];
      expect(onQuery?.weak).toBe(true);
      expect(EffectArray.some(onQuery?.decisionCalls ?? [], call => call.outcome === 'answers')).toBe(true);
    }).pipe(
      Effect.provideService(LocalDecisionRuntime, {
        decide: request =>
          Effect.succeed({
            _tag: 'answers' as const,
            items: EffectArray.map(request.items, () => ({relevant: {probability: 0.9, type: 'noul' as const}})),
          }),
      }),
      provideTestLayer(ApplicationLayer),
      TestClock.withLive,
    ),
  60_000,
);
