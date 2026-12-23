import {it as effectIt} from '@effect/vitest';
import {BunFileSystem, BunPath} from '@effect/platform-bun';
import {Array as EffectArray, Effect, FileSystem, Layer, Option, Record as EffectRecord} from 'effect';
import {describe, expect} from 'vitest';
import {ChildEnvironmentPolicy} from '@threadnote/platform/child-environment-policy';
import {RuntimeEntrypoint} from '@threadnote/platform/runtime-entrypoint';
import {SystemInfo} from '@threadnote/platform/system';
import {TestError} from '@threadnote/testing/test-error';
import {LocalDecisionRuntime, type LocalDecisionInput} from '../src/engine/decider.js';
import {localModelRuntimeLayer} from '../src/engine/local-model-runtime.js';
import {nodeLlamaCppEngineLayer} from '../src/engine/node-llama-cpp.js';
import {BUILTIN_MODEL_MANIFESTS} from '../src/models/builtin.js';
import {LocalModelCatalog} from '../src/models/catalog.js';
import {decideWithSelectedLocalModel} from '../src/models/inference.js';
import {LocalModelStore} from '../src/models/store.js';

const generation = Option.getOrThrow(
  EffectArray.findFirst(BUILTIN_MODEL_MANIFESTS, manifest => manifest.role === 'generation'),
);

const input: LocalDecisionInput = {
  items: [
    {
      document: 'Recall query: release steps.\n[c1] How to publish a patch release.',
      questions: {
        relevant: {instruction: 'Is c1 relevant to the query?', type: 'noul'},
        relation: {
          instruction: 'How does c1 relate to the query?',
          options: {same: 'The same subject', other: 'Another subject'},
          type: 'choice',
        },
      },
    },
  ],
  mode: 'wait',
  timeoutMilliseconds: 10_000,
};

function provideLayer<A, E, R>(layer: Layer.Layer<A, E, R>) {
  return <B, E2, R2>(effect: Effect.Effect<B, E2, R2>) =>
    Effect.scoped(Layer.build(layer).pipe(Effect.flatMap(context => effect.pipe(Effect.provide(context)))));
}

describe('local decisions', () => {
  effectIt.effect('answers a yes-or-no question and a choice question on the generation model', () => {
    const decided: {document: string; questions: unknown}[] = [];
    const decisionContext = {
      disposed: false,
      dispose: () => Promise.resolve(),
      warmup: () => Promise.resolve(),
      decide: (document: string, questions: Record<string, unknown>) => {
        decided.push({document, questions});
        return Promise.resolve({
          relation: {choice: 'same', probabilities: {other: 0.25, same: 0.75}, type: 'choice' as const},
          relevant: {type: 'noul' as const, value: 0.8},
        });
      },
    };
    const engine = nodeLlamaCppEngineLayer({
      loadModule: () =>
        Promise.resolve({
          LlamaChatSession: class {
            readonly disposed = false;
            dispose() {}
            prompt() {
              return Promise.reject(TestError.make({message: 'Unexpected generation'}));
            }
          },
          getLlama: () =>
            Promise.resolve({
              buildType: 'prebuilt' as const,
              cpuMathCores: 1,
              createGrammarForJsonSchema: () => Promise.reject(TestError.make({message: 'Unexpected grammar'})),
              disposed: false,
              dispose: () => Promise.resolve(),
              gpu: false as const,
              loadModel: () =>
                Promise.resolve({
                  createContext: () => Promise.reject(TestError.make({message: 'Unexpected generation context'})),
                  createDecisionContext: () => Promise.resolve(decisionContext),
                  createEmbeddingContext: () => Promise.reject(TestError.make({message: 'Unexpected embedding'})),
                  createRankingContext: () => Promise.reject(TestError.make({message: 'Unexpected ranking'})),
                  detokenize: () => '',
                  disposed: false,
                  dispose: () => Promise.resolve(),
                  tokenize: () => [],
                }),
            }),
        }),
    });
    return Effect.gen(function* () {
      const decisions = yield* LocalDecisionRuntime;
      const result = yield* decisions.decide({...input, manifest: generation, modelPath: '/models/generation.gguf'});
      expect(result._tag).toBe('answers');
      if (result._tag !== 'answers') return;
      const [answers] = result.items;
      expect(answers.relevant).toEqual({probability: 0.8, type: 'noul'});
      expect(answers.relation).toEqual({choice: 'same', probabilities: {other: 0.25, same: 0.75}, type: 'choice'});
      if (answers.relation.type !== 'choice') return;
      expect(
        EffectArray.reduce(EffectRecord.values(answers.relation.probabilities), 0, (sum, value) => sum + value),
      ).toBeCloseTo(1);
      expect(decided).toEqual([
        {
          document: input.items[0].document,
          questions: {
            relation: {
              criteria: {other: 'Another subject', same: 'The same subject'},
              instruction: 'How does c1 relate to the query?',
              type: 'choice',
            },
            relevant: {instruction: 'Is c1 relevant to the query?', type: 'noul'},
          },
        },
      ]);
    }).pipe(provideLayer(localModelRuntimeLayer(engine)));
  });

  effectIt.effect('returns the absent result and starts no download when no generation model is ready', () => {
    const system = SystemInfo.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RuntimeEntrypoint, {developmentEntrypoint: import.meta.path}),
          Layer.succeed(ChildEnvironmentPolicy, {
            preserveIntendedChild: environment => environment,
            sanitizeExternal: environment => environment,
          }),
        ),
      ),
    );
    const store = Layer.succeed(LocalModelStore, {
      install: () => Effect.die('No download permitted'),
      path: () => '/models/generation.gguf',
      remove: () => Effect.die('No removal permitted'),
      status: (_home, manifest) =>
        Effect.succeed({
          bytes: manifest.size,
          installed: true,
          modelId: manifest.id,
          partialBytes: 0,
          path: '/models/generation.gguf',
          verified: true,
        }),
      verify: () => Effect.die('No verification permitted'),
    });
    const decisions = Layer.succeed(LocalDecisionRuntime, {
      decide: () => Effect.die('No decision permitted'),
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-decider-'});
      expect(yield* decideWithSelectedLocalModel(home, input)).toEqual({_tag: 'absent'});
    }).pipe(
      provideLayer(
        Layer.mergeAll(
          BunFileSystem.layer,
          BunPath.layer,
          system,
          store,
          decisions,
          LocalModelCatalog.layer([generation]),
        ),
      ),
    );
  });
});
