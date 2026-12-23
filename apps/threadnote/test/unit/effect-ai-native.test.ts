import {Array as EffectArray, Option as EffectOption} from 'effect';
import {TestError} from '@threadnote/testing/test-error';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {expect, it} from '@effect/vitest';
import {Deferred, Effect, Exit, Fiber, Layer, Schema} from 'effect';
import {TestClock} from 'effect/testing';
import * as EmbeddingModel from 'effect/ai/EmbeddingModel';
import {describe} from 'vitest';
import {llamaEmbeddingModelLayer} from '@threadnote/inference/engine/embedding';
import {InferenceInterrupted, ModelLoadFailed} from '@threadnote/inference/engine/errors';
import {LlamaCppEngine} from '@threadnote/inference/engine/llama-cpp-engine';
import {nodeLlamaCppEngineLayer, resolveNativeEmbeddingGpuLayers} from '@threadnote/inference/engine/node-llama-cpp';
import {llamaStructuredGeneratorLayer, StructuredGenerator} from '@threadnote/inference/engine/structured-generator';
import {
  DECISION_MODEL_IDLE_UNLOAD_MILLISECONDS,
  localGenerationContextSize,
  localModelRuntimeLayer,
  LocalModelRuntime,
} from '@threadnote/inference/engine/local-model-runtime';
import {LocalDecisionRuntime, type LocalDecisionItem} from '@threadnote/inference/engine/decider';
import {BUILTIN_MODEL_MANIFESTS} from '@threadnote/inference/models/builtin';
import {CurrentBackgroundBatchAuthority} from '@threadnote/inference/background/admission';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

describe('Effect AI native harness', () => {
  it.effect('uses the reviewed ModernBERT pair template without duplicate separator tokens', () => {
    let loadOptions: unknown;
    const engine = Layer.succeed(
      LlamaCppEngine,
      LlamaCppEngine.of({
        diagnostics: {backend: 'fake', buildType: 'prebuilt', cpuMathCores: 4},
        loadEmbeddingSession: () => Effect.die(TestError.make({message: 'Unexpected embedding model load'})),
        loadGenerationSession: () => Effect.die(TestError.make({message: 'Unexpected generation model load'})),
        loadRankingSession: options =>
          Effect.sync(() => {
            loadOptions = options;
            return {
              modelId: options.modelId,
              rank: (_query, documents) => Effect.succeed(EffectArray.map(documents, () => 0.5)),
            };
          }),
      }),
    );
    return Effect.scoped(
      Effect.gen(function* () {
        const builtin = EffectOption.getOrUndefined(
          EffectArray.findFirst(BUILTIN_MODEL_MANIFESTS, candidate => candidate.role === 'reranker'),
        )!;
        const manifest = {...builtin, architecture: 'modern-bert'};
        const runtime = yield* LocalModelRuntime;
        yield* runtime.rerank({
          documents: ['document'],
          manifest,
          modelPath: '/models/modernbert.gguf',
          query: 'query',
        });
        expect(loadOptions).toEqual(expect.objectContaining({rankingTemplate: '[CLS]{{query}}[SEP]{{document}}[SEP]'}));
      }).pipe(provideTestLayer(localModelRuntimeLayer(engine))),
    );
  });

  it('sizes generation context for the request while preserving the model limit for large prompts', () => {
    const manifest = EffectOption.getOrUndefined(
      EffectArray.findFirst(BUILTIN_MODEL_MANIFESTS, candidate => candidate.role === 'generation'),
    )!;
    const small = localGenerationContextSize({
      jsonSchema: {properties: {searchPhrases: {type: 'array'}}, type: 'object'},
      manifest,
      maxTokens: 192,
      modelPath: '/models/generation.gguf',
      prompt: 'Generate safe search metadata for a short memory.',
      system: 'Return JSON.',
    });
    const large = localGenerationContextSize({
      jsonSchema: {properties: {draft: {type: 'string'}}, type: 'object'},
      manifest,
      maxTokens: 4_000,
      modelPath: '/models/generation.gguf',
      // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The runtime count is not proven nonnegative; native repeat throws RangeError for negative counts while Effect String repeat returns an empty string.
      prompt: 'x'.repeat(manifest.contextLimit),
      system: 'Return JSON.',
    });

    expect(small).toBe(2_048);
    expect(large).toBe(manifest.contextLimit);
  });

  it('limits the built-in embedding model to zero GPU layers only on Darwin arm64', () => {
    const embedding = EffectOption.getOrUndefined(
      EffectArray.findFirst(BUILTIN_MODEL_MANIFESTS, candidate => candidate.role === 'embedding'),
    )!;
    const modelDarwinArm64GpuLayers =
      'darwinArm64EmbeddingGpuLayers' in embedding.runtime
        ? embedding.runtime.darwinArm64EmbeddingGpuLayers
        : undefined;
    expect(modelDarwinArm64GpuLayers).toBe(0);
    expect(
      resolveNativeEmbeddingGpuLayers({
        architecture: 'arm64',
        modelDarwinArm64GpuLayers,
        platform: 'darwin',
      }),
    ).toBe(0);
    expect(
      resolveNativeEmbeddingGpuLayers({
        architecture: 'x64',
        modelDarwinArm64GpuLayers,
        platform: 'darwin',
      }),
    ).toBeUndefined();
    expect(
      resolveNativeEmbeddingGpuLayers({
        architecture: 'arm64',
        modelDarwinArm64GpuLayers,
        platform: 'linux',
      }),
    ).toBeUndefined();
  });

  it.effect('adapts ordered batches without loading a native module', () =>
    Effect.gen(function* () {
      const batches: string[][] = [];
      const engine = Layer.succeed(
        LlamaCppEngine,
        LlamaCppEngine.of({
          diagnostics: {backend: 'fake', buildType: 'prebuilt', cpuMathCores: 4},
          loadEmbeddingSession: options =>
            Effect.succeed({
              dimensions: options.dimensions,
              embedMany: inputs =>
                Effect.sync(() => {
                  batches.push([...inputs]);
                  return EffectArray.map(inputs, (input, index) => [input.length, index]);
                }),
              modelId: options.modelId,
            }),
          loadGenerationSession: () => Effect.die(TestError.make({message: 'Unexpected generation model load'})),
          loadRankingSession: () => Effect.die(TestError.make({message: 'Unexpected ranking model load'})),
        }),
      );
      const result = yield* Effect.gen(function* () {
        const embedding = yield* EmbeddingModel.EmbeddingModel;
        return yield* embedding.embedMany(['alpha', 'b']);
      }).pipe(
        provideTestLayer(
          llamaEmbeddingModelLayer({
            dimensions: 2,
            modelId: 'fake-embedding',
            modelPath: '/models/fake.gguf',
          }).pipe(Layer.provide(engine)),
        ),
      );
      expect(EffectArray.map(result.embeddings, item => item.vector)).toEqual([
        [5, 0],
        [1, 1],
      ]);
      expect(batches).toEqual([['alpha', 'b']]);
    }),
  );

  it.effect('batches concurrent single-input calls through Effect EmbeddingModel', () =>
    Effect.gen(function* () {
      const batches: string[][] = [];
      const engine = Layer.succeed(
        LlamaCppEngine,
        LlamaCppEngine.of({
          diagnostics: {backend: 'fake', buildType: 'prebuilt', cpuMathCores: 4},
          loadEmbeddingSession: options =>
            Effect.succeed({
              dimensions: options.dimensions,
              embedMany: inputs =>
                Effect.sync(() => {
                  batches.push([...inputs]);
                  return EffectArray.map(inputs, input => [input.length]);
                }),
              modelId: options.modelId,
            }),
          loadGenerationSession: () => Effect.die(TestError.make({message: 'Unexpected generation model load'})),
          loadRankingSession: () => Effect.die(TestError.make({message: 'Unexpected ranking model load'})),
        }),
      );
      const result = yield* Effect.gen(function* () {
        const embedding = yield* EmbeddingModel.EmbeddingModel;
        return yield* Effect.all([embedding.embed('one'), embedding.embed('three')], {
          batching: true,
          concurrency: 'unbounded',
        });
      }).pipe(
        provideTestLayer(
          llamaEmbeddingModelLayer({
            dimensions: 1,
            modelId: 'fake-embedding',
            modelPath: '/models/fake.gguf',
          }).pipe(Layer.provide(engine)),
        ),
      );
      expect(EffectArray.map(result, item => item.vector)).toEqual([[3], [5]]);
      expect(batches).toEqual([['one', 'three']]);
    }),
  );

  it.effect('enforces prebuilt-only initialization and native disposal order', () =>
    Effect.gen(function* () {
      const events: string[] = [];
      const calls: unknown[] = [];
      const embeddingContextCalls: unknown[] = [];
      const modelLoadCalls: unknown[] = [];
      const layer = nodeLlamaCppEngineLayer({
        embeddingContextPoolSize: 1,
        embeddingGpuLayers: 0,
        loadModule: () =>
          Promise.resolve({
            getLlama: options => {
              calls.push(options);
              return Promise.resolve({
                buildType: 'prebuilt' as const,
                cpuMathCores: 8,
                disposed: false,
                dispose: () => {
                  events.push('llama:dispose');
                  return Promise.resolve();
                },
                gpu: 'metal',
                loadModel: options => {
                  modelLoadCalls.push(options);
                  return Promise.resolve({
                    createEmbeddingContext: options => {
                      embeddingContextCalls.push(options);
                      return Promise.resolve({
                        disposed: false,
                        dispose: () => {
                          events.push('context:dispose');
                          return Promise.resolve();
                        },
                        getEmbeddingFor: (input: string) => Promise.resolve({vector: [input.length, 1]}),
                      });
                    },
                    createRankingContext: () => Promise.reject(TestError.make({message: 'Unexpected ranking context'})),
                    detokenize: (tokens: readonly number[]) => String.fromCodePoint(...tokens),
                    disposed: false,
                    dispose: () => {
                      events.push('model:dispose');
                      return Promise.resolve();
                    },
                    tokenize: (text: string) =>
                      EffectArray.map([...text], character =>
                        Effect2.pipe(
                          character,
                          EffectString.codePointAt(0),
                          Effect2.Option.getOrElse(() => undefined),
                        )!,
                      ),
                  });
                },
              });
            },
          }),
      });

      yield* Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* LlamaCppEngine;
          expect(engine.diagnostics).toEqual({backend: 'metal', buildType: 'prebuilt', cpuMathCores: 8});
          const session = yield* engine.loadEmbeddingSession({
            dimensions: 2,
            modelId: 'fake',
            modelPath: '/models/fake.gguf',
          });
          expect(yield* session.embedMany(['abc'])).toEqual([[3, 1]]);
        }),
      ).pipe(provideTestLayer(layer));

      expect(calls).toEqual([
        {
          build: 'never',
          debug: false,
          logger: expect.any(Function),
          logLevel: 'disabled',
          progressLogs: false,
          skipDownload: true,
          usePrebuiltBinaries: true,
        },
      ]);
      const call = calls[0];
      if (typeof call !== 'object' || call === null || !('logger' in call) || typeof call.logger !== 'function') {
        throw new Error('Expected native logger options in the first model load call.');
      }
      const nativeLogger = call.logger;
      expect(nativeLogger('error', '[node-llama-cpp] load warning')).toBeUndefined();
      expect(modelLoadCalls).toEqual([
        {
          gpuLayers: 0,
          ignoreMemorySafetyChecks: false,
          loadSignal: expect.any(AbortSignal),
          modelPath: '/models/fake.gguf',
        },
      ]);
      expect(embeddingContextCalls).toEqual([
        {
          contextSize: undefined,
          createSignal: expect.any(AbortSignal),
          ignoreMemorySafetyChecks: false,
        },
      ]);
      expect(events).toEqual(['context:dispose', 'model:dispose', 'llama:dispose']);
    }),
  );

  it.effect('creates extra background contexts only up to the parallelism a turn was granted', () =>
    Effect.gen(function* () {
      const contextThreads: unknown[] = [];
      const layer = nodeLlamaCppEngineLayer({
        background: true,
        embeddingGpuLayers: 0,
        loadModule: () =>
          Promise.resolve({
            getLlama: () =>
              Promise.resolve({
                buildType: 'prebuilt' as const,
                cpuMathCores: 8,
                disposed: false,
                dispose: () => Promise.resolve(),
                gpu: false as const,
                loadModel: () =>
                  Promise.resolve({
                    createEmbeddingContext: (options: {readonly threads?: number}) => {
                      contextThreads.push(options.threads);
                      return Promise.resolve({
                        disposed: false,
                        dispose: () => Promise.resolve(),
                        getEmbeddingFor: (input: string) => Promise.resolve({vector: [input.length, 1]}),
                      });
                    },
                    createRankingContext: () => Promise.reject(TestError.make({message: 'Unexpected ranking context'})),
                    detokenize: (tokens: readonly number[]) => String.fromCodePoint(...tokens),
                    disposed: false,
                    dispose: () => Promise.resolve(),
                    tokenize: (text: string) => EffectArray.map([...text], () => 1),
                  }),
              }),
          }),
      });
      yield* Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* LlamaCppEngine;
          const session = yield* engine.loadEmbeddingSession({dimensions: 2, modelId: 'fake', modelPath: 'fake.gguf'});
          // Load and an ungranted request keep one single-thread context.
          expect(yield* session.embedMany(['a', 'bb', 'ccc'])).toHaveLength(3);
          expect(contextThreads).toEqual([1]);
          expect(contextThreads).toEqual([1]);
          const authority = {
            home: '/home',
            domain: 'graph' as const,
            owner: {processId: 1, identityKind: 'runtime' as const, token: '00000000-0000-4000-8000-000000000001'},
          };
          const granted = session
            .embedMany(['a', 'bb', 'ccc'])
            .pipe(Effect.provideService(CurrentBackgroundBatchAuthority, {...authority, parallelism: 3}));
          yield* granted;
          // Eight cores plan four contexts; a grant of three creates only two more.
          expect(contextThreads).toEqual([1, 1, 1]);
          yield* granted;
          expect(contextThreads).toEqual([1, 1, 1]);
        }),
      ).pipe(provideTestLayer(layer));
    }),
  );

  it.effect('tokenizes and pools overlong embedding inputs within the model context', () =>
    Effect.gen(function* () {
      const embeddedWindows: string[] = [];
      let activeEmbeddings = 0;
      let maximumActiveEmbeddings = 0;
      const input = String.fromCodePoint(...Array.from({length: 80}, (_, index) => 33 + index));
      const layer = nodeLlamaCppEngineLayer({
        loadModule: () =>
          Promise.resolve({
            getLlama: () =>
              Promise.resolve({
                buildType: 'prebuilt' as const,
                cpuMathCores: 8,
                disposed: false,
                dispose: () => Promise.resolve(),
                gpu: false as const,
                loadModel: () =>
                  Promise.resolve({
                    createEmbeddingContext: () =>
                      Promise.resolve({
                        disposed: false,
                        dispose: () => Promise.resolve(),
                        getEmbeddingFor: async (input: string) => {
                          activeEmbeddings += 1;
                          maximumActiveEmbeddings = Math.max(maximumActiveEmbeddings, activeEmbeddings);
                          embeddedWindows.push(input);
                          const index = embeddedWindows.length - 1;
                          await Promise.resolve();
                          activeEmbeddings -= 1;
                          return {vector: [index + 1, 6 - index]};
                        },
                      }),
                    createRankingContext: () => Promise.reject(TestError.make({message: 'Unexpected ranking context'})),
                    detokenize: (tokens: readonly number[]) => String.fromCodePoint(...tokens),
                    disposed: false,
                    dispose: () => Promise.resolve(),
                    tokenize: (text: string) =>
                      EffectArray.map([...text], character =>
                        Effect2.pipe(
                          character,
                          EffectString.codePointAt(0),
                          Effect2.Option.getOrElse(() => undefined),
                        )!,
                      ),
                  }),
              }),
          }),
      });

      const vector = yield* Effect.scoped(
        Effect.gen(function* () {
          const engine = yield* LlamaCppEngine;
          const session = yield* engine.loadEmbeddingSession({
            contextSize: 32,
            dimensions: 2,
            modelId: 'fake',
            modelPath: '/models/fake.gguf',
          });
          return (yield* session.embedMany([input, 'tail']))[0];
        }),
      ).pipe(provideTestLayer(layer));

      expect(embeddedWindows).toEqual([
        Effect2.pipe(input, EffectString.slice(0, 16)),
        Effect2.pipe(input, EffectString.slice(14, 30)),
        Effect2.pipe(input, EffectString.slice(28, 44)),
        Effect2.pipe(input, EffectString.slice(42, 58)),
        Effect2.pipe(input, EffectString.slice(56, 72)),
        Effect2.pipe(input, EffectString.slice(70, 80)),
        'tail',
      ]);
      expect(maximumActiveEmbeddings).toBe(1);
      const magnitude = Math.sqrt(300 ** 2 + 330 ** 2);
      expect(vector?.[0]).toBeCloseTo(300 / magnitude, 10);
      expect(vector?.[1]).toBeCloseTo(330 / magnitude, 10);
    }),
  );

  it.effect('generates JSON-schema output and disposes chat resources before the model runtime', () =>
    Effect.gen(function* () {
      const events: string[] = [];
      class FakeChatSession {
        readonly disposed = false;
        constructor(
          readonly options: {
            readonly contextSequence: unknown;
            readonly systemPrompt?: string;
          },
        ) {}
        dispose() {
          events.push('chat:dispose');
        }
        prompt(_prompt: string) {
          return Promise.resolve('{"answer":"native"}');
        }
      }
      const nativeModel = {
        createContext() {
          if (this !== nativeModel)
            return Promise.reject(TestError.make({message: 'createContext was called without its model'}));
          return Promise.resolve({
            disposed: false,
            dispose: () => {
              events.push('context:dispose');
              return Promise.resolve();
            },
            getSequence: () => ({id: 1}),
          });
        },
        createEmbeddingContext: () => Promise.reject(TestError.make({message: 'Unexpected embedding context'})),
        createRankingContext: () => Promise.reject(TestError.make({message: 'Unexpected ranking context'})),
        detokenize: (tokens: readonly number[]) => String.fromCodePoint(...tokens),
        disposed: false,
        dispose: () => {
          events.push('model:dispose');
          return Promise.resolve();
        },
        tokenize: (text: string) =>
          EffectArray.map([...text], character =>
            Effect2.pipe(
              character,
              EffectString.codePointAt(0),
              Effect2.Option.getOrElse(() => undefined),
            )!,
          ),
      };
      const nativeLlama = {
        buildType: 'prebuilt' as const,
        cpuMathCores: 4,
        createGrammarForJsonSchema(schema: Readonly<Record<string, unknown>>) {
          if (this !== nativeLlama) {
            return Promise.reject(
              TestError.make({message: 'createGrammarForJsonSchema was called without its llama runtime'}),
            );
          }
          expect(schema).toMatchObject({type: 'object'});
          return Promise.resolve({parse: (json: string) => JSON.parse(json) as unknown});
        },
        disposed: false,
        dispose: () => {
          events.push('llama:dispose');
          return Promise.resolve();
        },
        gpu: false as const,
        loadModel: () => Promise.resolve(nativeModel),
      };
      const engineLayer = nodeLlamaCppEngineLayer({
        loadModule: () =>
          Promise.resolve({
            LlamaChatSession: FakeChatSession,
            getLlama: () => Promise.resolve(nativeLlama),
          }),
      });
      const generatorLayer = llamaStructuredGeneratorLayer({
        contextSize: 512,
        modelId: 'fake-generation',
        modelPath: '/models/fake.gguf',
      }).pipe(Layer.provide(engineLayer));

      const result = yield* Effect.scoped(
        Effect.gen(function* () {
          const generator = yield* StructuredGenerator;
          return yield* generator.generate({
            jsonSchema: {
              additionalProperties: false,
              properties: {answer: {type: 'string'}},
              required: ['answer'],
              type: 'object',
            },
            maxTokens: 32,
            prompt: 'Return JSON.',
            seed: 0,
            system: 'Be exact.',
          });
        }),
      ).pipe(provideTestLayer(generatorLayer));

      expect(result).toEqual({answer: 'native'});
      expect(events).toEqual(['chat:dispose', 'context:dispose', 'model:dispose', 'llama:dispose']);
    }),
  );

  it.effect('returns an actionable typed error when no compatible bundled runtime exists', () =>
    Effect.gen(function* () {
      class NoBinaryFoundError extends Schema.TaggedError<NoBinaryFoundError, {readonly brand: unique symbol}>()(
        'NoBinaryFoundError',
        {
          cause: Schema.optionalKey(Schema.Defect()),
          message: Schema.String,
        },
      ) {}
      const exit = yield* LlamaCppEngine.pipe(
        provideTestLayer(
          nodeLlamaCppEngineLayer({
            loadModule: () =>
              Promise.resolve({
                getLlama: () => Promise.reject(NoBinaryFoundError.make({message: 'unsupported fixture'})),
              }),
          }),
        ),
        Effect.exit,
      );
      expect(Exit.isFailure(exit)).toBe(true);
      if (Exit.isFailure(exit)) {
        expect(exit.cause.toString()).toContain('UnsupportedNativeRuntime');
        expect(exit.cause.toString()).toContain('requests never compile llama.cpp');
        expect(exit.cause.toString()).toContain('Rebuild or reinstall');
      }
    }),
  );

  it.effect('keeps retrieval sessions warm and releases heavyweight generation sessions after each request', () => {
    const loads = {embedding: 0, generation: 0, reranker: 0};
    const embeddingLoadOptions: unknown[] = [];
    let releasedGenerationSessions = 0;
    const engine = Layer.succeed(
      LlamaCppEngine,
      LlamaCppEngine.of({
        diagnostics: {backend: 'fake', buildType: 'prebuilt', cpuMathCores: 4},
        loadEmbeddingSession: options =>
          Effect.sync(() => {
            loads.embedding += 1;
            embeddingLoadOptions.push(options);
            return {
              dimensions: options.dimensions,
              embedMany: inputs =>
                Effect.succeed(EffectArray.map(inputs, input => Array(options.dimensions).fill(input.length))),
              modelId: options.modelId,
            };
          }),
        loadGenerationSession: options =>
          Effect.acquireRelease(
            Effect.sync(() => {
              loads.generation += 1;
              return {
                generate: request => Effect.succeed({model: options.modelId, prompt: request.prompt}),
                loadDecisionSession: () => Effect.die(TestError.make({message: 'Unexpected decision context'})),
                modelId: options.modelId,
              };
            }),
            () => Effect.sync(() => (releasedGenerationSessions += 1)),
          ),
        loadRankingSession: options =>
          Effect.sync(() => {
            loads.reranker += 1;
            return {
              modelId: options.modelId,
              rank: (_query, documents) => Effect.succeed(EffectArray.map(documents, (_, index) => index / 10)),
            };
          }),
      }),
    );
    return Effect.scoped(
      Effect.gen(function* () {
        const embedding = EffectOption.getOrUndefined(
          EffectArray.findFirst(BUILTIN_MODEL_MANIFESTS, candidate => candidate.role === 'embedding'),
        )!;
        const generation = EffectOption.getOrUndefined(
          EffectArray.findFirst(BUILTIN_MODEL_MANIFESTS, candidate => candidate.role === 'generation'),
        )!;
        const reranker = EffectOption.getOrUndefined(
          EffectArray.findFirst(BUILTIN_MODEL_MANIFESTS, candidate => candidate.role === 'reranker'),
        )!;

        const runtime = yield* LocalModelRuntime;
        for (let index = 0; index < 2; index += 1) {
          yield* runtime.embedMany({inputs: ['alpha'], manifest: embedding, modelPath: '/models/embed.gguf'});
          yield* runtime.rerank({
            documents: ['one', 'two'],
            manifest: reranker,
            modelPath: '/models/rerank.gguf',
            query: 'query',
          });
          yield* runtime.generate({
            jsonSchema: {type: 'object'},
            manifest: generation,
            maxTokens: 16,
            modelPath: '/models/generate.gguf',
            prompt: 'return json',
          });
        }
        expect(loads).toEqual({embedding: 1, generation: 2, reranker: 1});
        expect(embeddingLoadOptions).toEqual([
          expect.objectContaining({darwinArm64EmbeddingGpuLayers: 0, modelId: embedding.id}),
        ]);
        expect(releasedGenerationSessions).toBe(2);
      }).pipe(provideTestLayer(localModelRuntimeLayer(engine))),
    );
  });

  it.effect('evicts interrupted embedding and reranking sessions before the next request', () => {
    const loads = {embedding: 0, reranker: 0};
    const engine = Layer.succeed(
      LlamaCppEngine,
      LlamaCppEngine.of({
        diagnostics: {backend: 'fake', buildType: 'prebuilt', cpuMathCores: 4},
        loadEmbeddingSession: options =>
          Effect.sync(() => {
            loads.embedding += 1;
            const interrupted = loads.embedding === 1;
            return {
              dimensions: options.dimensions,
              embedMany: inputs =>
                interrupted
                  ? Effect.fail(
                      InferenceInterrupted.make({
                        message: 'embedding interrupted',
                        modelId: options.modelId,
                        operation: 'embedding',
                      }),
                    )
                  : Effect.succeed(EffectArray.map(inputs, input => Array(options.dimensions).fill(input.length))),
              modelId: options.modelId,
            };
          }),
        loadGenerationSession: () => Effect.die(TestError.make({message: 'Unexpected generation model load'})),
        loadRankingSession: options =>
          Effect.sync(() => {
            loads.reranker += 1;
            const interrupted = loads.reranker === 1;
            return {
              modelId: options.modelId,
              rank: (_query: string, documents: readonly string[]) =>
                interrupted
                  ? Effect.fail(
                      InferenceInterrupted.make({
                        message: 'reranking interrupted',
                        modelId: options.modelId,
                        operation: 'reranking',
                      }),
                    )
                  : Effect.succeed(EffectArray.map(documents, (_, index) => index / 10)),
            };
          }),
      }),
    );
    return Effect.scoped(
      Effect.gen(function* () {
        const embedding = EffectOption.getOrUndefined(
          EffectArray.findFirst(BUILTIN_MODEL_MANIFESTS, candidate => candidate.role === 'embedding'),
        )!;
        const reranker = EffectOption.getOrUndefined(
          EffectArray.findFirst(BUILTIN_MODEL_MANIFESTS, candidate => candidate.role === 'reranker'),
        )!;
        const runtime = yield* LocalModelRuntime;

        expect(
          Exit.isFailure(
            yield* Effect.exit(
              runtime.embedMany({inputs: ['alpha'], manifest: embedding, modelPath: '/models/embed.gguf'}),
            ),
          ),
        ).toBe(true);
        expect(
          yield* runtime.embedMany({inputs: ['alpha'], manifest: embedding, modelPath: '/models/embed.gguf'}),
        ).toHaveLength(1);

        expect(
          Exit.isFailure(
            yield* Effect.exit(
              runtime.rerank({
                documents: ['one', 'two'],
                manifest: reranker,
                modelPath: '/models/rerank.gguf',
                query: 'query',
              }),
            ),
          ),
        ).toBe(true);
        expect(
          yield* runtime.rerank({
            documents: ['one', 'two'],
            manifest: reranker,
            modelPath: '/models/rerank.gguf',
            query: 'query',
          }),
        ).toEqual([0, 0.1]);
        expect(loads).toEqual({embedding: 2, reranker: 2});
      }).pipe(provideTestLayer(localModelRuntimeLayer(engine))),
    );
  });

  it.effect('releases a generation session when the request is interrupted', () => {
    let loaded = false;
    let releases = 0;
    const engine = Layer.succeed(
      LlamaCppEngine,
      LlamaCppEngine.of({
        diagnostics: {backend: 'fake', buildType: 'prebuilt', cpuMathCores: 4},
        loadEmbeddingSession: () => Effect.die(TestError.make({message: 'Unexpected embedding model load'})),
        loadGenerationSession: options =>
          Effect.acquireRelease(
            Effect.sync(() => {
              loaded = true;
              return {
                generate: () => Effect.never,
                loadDecisionSession: () => Effect.die(TestError.make({message: 'Unexpected decision context'})),
                modelId: options.modelId,
              };
            }),
            () => Effect.sync(() => (releases += 1)),
          ),
        loadRankingSession: () => Effect.die(TestError.make({message: 'Unexpected reranker model load'})),
      }),
    );
    return Effect.scoped(
      Effect.gen(function* () {
        const generation = EffectOption.getOrUndefined(
          EffectArray.findFirst(BUILTIN_MODEL_MANIFESTS, candidate => candidate.role === 'generation'),
        )!;
        const runtime = yield* LocalModelRuntime;
        const fiber = yield* Effect.forkChild(
          runtime.generate({
            jsonSchema: {type: 'object'},
            manifest: generation,
            maxTokens: 16,
            modelPath: '/models/generate.gguf',
            prompt: 'return json',
          }),
        );
        while (!loaded) yield* Effect.yieldNow;
        yield* Fiber.interrupt(fiber);
        expect(releases).toBe(1);
      }).pipe(provideTestLayer(localModelRuntimeLayer(engine))),
    );
  });
  describe('local decisions', () => {
    const manifestFor = (role: 'embedding' | 'generation' | 'reranker') =>
      EffectOption.getOrUndefined(
        EffectArray.findFirst(BUILTIN_MODEL_MANIFESTS, candidate => candidate.role === role),
      )!;
    const item: LocalDecisionItem = {
      document: 'Recall query: release steps.',
      questions: {relevant: {instruction: 'Is the candidate relevant?', type: 'noul'}},
    };
    const decideRequest = (mode: 'no-wait' | 'wait', timeoutMilliseconds = 3_000) => ({
      items: [item, item],
      manifest: manifestFor('generation'),
      mode,
      modelPath: '/models/generate.gguf',
      timeoutMilliseconds,
    });

    function decisionEngine(options: {
      readonly loadGate?: Deferred.Deferred<void>;
      readonly decide?: (call: number) => Effect.Effect<void>;
      readonly failedLoads?: number;
      readonly generateGate?: Deferred.Deferred<void>;
      readonly generateStarted?: Deferred.Deferred<void>;
    }) {
      const counts = {
        decideCalls: 0,
        decisionContexts: 0,
        generationContextSizes: [] as unknown[],
        generationDisposals: 0,
        generationLoads: 0,
      };
      const layer = Layer.succeed(
        LlamaCppEngine,
        LlamaCppEngine.of({
          diagnostics: {backend: 'fake', buildType: 'prebuilt', cpuMathCores: 4},
          loadEmbeddingSession: embedding =>
            Effect.succeed({
              dimensions: embedding.dimensions,
              embedMany: inputs => Effect.succeed(EffectArray.map(inputs, () => Array(embedding.dimensions).fill(0))),
              modelId: embedding.modelId,
            }),
          loadGenerationSession: generation =>
            Effect.gen(function* () {
              counts.generationLoads += 1;
              if (options.loadGate) yield* Deferred.await(options.loadGate);
              if (counts.generationLoads <= (options.failedLoads ?? 0))
                return yield* ModelLoadFailed.make({
                  cause: TestError.make({message: 'load failed'}),
                  message: 'load failed',
                  modelId: generation.modelId,
                });
              yield* Effect.addFinalizer(() => Effect.sync(() => (counts.generationDisposals += 1)));
              return {
                generate: request =>
                  (options.generateStarted ? Deferred.succeed(options.generateStarted, undefined) : Effect.void).pipe(
                    Effect.andThen(options.generateGate ? Deferred.await(options.generateGate) : Effect.void),
                    Effect.andThen(
                      Effect.sync(() => {
                        counts.generationContextSizes.push(request.contextSize);
                        return {ok: true};
                      }),
                    ),
                  ),
                loadDecisionSession: () =>
                  Effect.sync(() => {
                    counts.decisionContexts += 1;
                    return {
                      decide: () =>
                        Effect.suspend(() => options.decide?.(++counts.decideCalls) ?? Effect.void).pipe(
                          Effect.as({relevant: {probability: 0.9, type: 'noul' as const}}),
                        ),
                    };
                  }),
                modelId: generation.modelId,
              };
            }),
          loadRankingSession: ranking =>
            Effect.succeed({
              modelId: ranking.modelId,
              rank: (_query, documents) => Effect.succeed(EffectArray.map(documents, () => 0.5)),
            }),
        }),
      );
      return {counts, layer};
    }

    it.effect('reuses one decision context and one model for decisions and generation', () => {
      const engine = decisionEngine({});
      return Effect.gen(function* () {
        const decisions = yield* LocalDecisionRuntime;
        const runtime = yield* LocalModelRuntime;
        expect((yield* decisions.decide(decideRequest('wait')))._tag).toBe('answers');
        expect((yield* decisions.decide(decideRequest('no-wait')))._tag).toBe('answers');
        yield* runtime.generate({
          jsonSchema: {type: 'object'},
          manifest: manifestFor('generation'),
          maxTokens: 16,
          modelPath: '/models/generate.gguf',
          prompt: 'return json',
        });
        expect(engine.counts.generationLoads).toBe(1);
        expect(engine.counts.decisionContexts).toBe(1);
        expect(engine.counts.generationContextSizes).toEqual([2_048]);
      }).pipe(provideTestLayer(localModelRuntimeLayer(engine.layer)));
    });

    it.effect('returns loading without waiting, keeps the load after the request and answers later', () => {
      const loadGate = Deferred.makeUnsafe<void>();
      const engine = decisionEngine({loadGate});
      return Effect.gen(function* () {
        const decisions = yield* LocalDecisionRuntime;
        expect(yield* decisions.decide(decideRequest('no-wait'))).toEqual({_tag: 'loading'});
        const waiting = yield* Effect.forkChild(decisions.decide(decideRequest('wait')));
        yield* TestClock.adjust(3_000);
        expect(yield* Fiber.join(waiting)).toEqual({_tag: 'loading'});
        const answered = yield* Effect.forkChild(decisions.decide(decideRequest('wait')));
        yield* Effect.yieldNow;
        yield* Deferred.succeed(loadGate, undefined);
        const result = yield* Fiber.join(answered);
        expect(result._tag).toBe('answers');
        expect(result._tag === 'answers' && result.items).toHaveLength(2);
        expect(yield* decisions.decide(decideRequest('no-wait'))).toMatchObject({_tag: 'answers'});
        expect(engine.counts.generationLoads).toBe(1);
      }).pipe(provideTestLayer(localModelRuntimeLayer(engine.layer)));
    });

    it.effect('serves embedding and reranking during a decision load and joins generation to that load', () => {
      const loadGate = Deferred.makeUnsafe<void>();
      const engine = decisionEngine({loadGate});
      return Effect.gen(function* () {
        const decisions = yield* LocalDecisionRuntime;
        const runtime = yield* LocalModelRuntime;
        expect(yield* decisions.decide(decideRequest('no-wait'))).toEqual({_tag: 'loading'});
        expect(
          yield* runtime.embedMany({
            inputs: ['alpha'],
            manifest: manifestFor('embedding'),
            modelPath: '/models/e.gguf',
          }),
        ).toHaveLength(1);
        expect(
          yield* runtime.rerank({
            documents: ['one'],
            manifest: manifestFor('reranker'),
            modelPath: '/models/r.gguf',
            query: 'q',
          }),
        ).toEqual([0.5]);
        const generation = yield* Effect.forkChild(
          runtime.generate({
            jsonSchema: {type: 'object'},
            manifest: manifestFor('generation'),
            maxTokens: 16,
            modelPath: '/models/generate.gguf',
            prompt: 'return json',
          }),
        );
        for (let index = 0; index < 10; index += 1) yield* Effect.yieldNow;
        expect(generation.pollUnsafe()).toBeUndefined();
        yield* Deferred.succeed(loadGate, undefined);
        expect(yield* Fiber.join(generation)).toEqual({ok: true});
        expect(engine.counts.generationLoads).toBe(1);
      }).pipe(provideTestLayer(localModelRuntimeLayer(engine.layer)));
    });

    it.effect('reports a failed load once to the next decision and then loads again', () => {
      const engine = decisionEngine({failedLoads: 1});
      return Effect.gen(function* () {
        const decisions = yield* LocalDecisionRuntime;
        const runtime = yield* LocalModelRuntime;
        expect(yield* decisions.decide(decideRequest('no-wait'))).toEqual({_tag: 'loading'});
        yield* Effect.yieldNow;
        // Generation loads per request and leaves the failure for the decision caller.
        yield* runtime.generate({
          jsonSchema: {type: 'object'},
          manifest: manifestFor('generation'),
          maxTokens: 16,
          modelPath: '/models/generate.gguf',
          prompt: 'return json',
        });
        const failed = yield* Effect.exit(decisions.decide(decideRequest('no-wait')));
        expect(Exit.isFailure(failed) && failed.cause.toString()).toContain('ModelLoadFailed');
        expect(yield* decisions.decide(decideRequest('no-wait'))).toEqual({_tag: 'loading'});
        expect((yield* decisions.decide(decideRequest('wait')))._tag).toBe('answers');
        expect(engine.counts.generationLoads).toBe(3);
      }).pipe(provideTestLayer(localModelRuntimeLayer(engine.layer)));
    });

    it.effect('returns timeout at the deadline on a loaded model and keeps the model warm', () => {
      const engine = decisionEngine({decide: call => (call === 1 ? Effect.never : Effect.void)});
      return Effect.gen(function* () {
        const decisions = yield* LocalDecisionRuntime;
        const runtime = yield* LocalModelRuntime;
        const first = yield* Effect.forkChild(decisions.decide(decideRequest('wait')));
        yield* TestClock.adjust(3_000);
        expect(yield* Fiber.join(first)).toEqual({_tag: 'timeout'});
        expect(
          yield* runtime.embedMany({
            inputs: ['alpha'],
            manifest: manifestFor('embedding'),
            modelPath: '/models/e.gguf',
          }),
        ).toHaveLength(1);
        expect((yield* decisions.decide(decideRequest('no-wait')))._tag).toBe('answers');
        expect(engine.counts.generationLoads).toBe(1);
        expect(engine.counts.decisionContexts).toBe(1);
      }).pipe(provideTestLayer(localModelRuntimeLayer(engine.layer)));
    });

    it.effect(
      'unloads the decision model after the idle time from the last decision, also with embedding traffic',
      () => {
        const engine = decisionEngine({});
        const generateRequest = {
          jsonSchema: {type: 'object'},
          manifest: manifestFor('generation'),
          maxTokens: 16,
          modelPath: '/models/generate.gguf',
          prompt: 'return json',
        };
        return Effect.gen(function* () {
          const decisions = yield* LocalDecisionRuntime;
          const runtime = yield* LocalModelRuntime;
          const embed = runtime.embedMany({
            inputs: ['alpha'],
            manifest: manifestFor('embedding'),
            modelPath: '/e.gguf',
          });
          expect((yield* decisions.decide(decideRequest('wait')))._tag).toBe('answers');
          yield* TestClock.adjust(DECISION_MODEL_IDLE_UNLOAD_MILLISECONDS - 1_000);
          expect((yield* decisions.decide(decideRequest('no-wait')))._tag).toBe('answers');
          for (let minute = 0; minute < 4; minute += 1) {
            yield* TestClock.adjust(60_000);
            yield* embed;
          }
          expect(engine.counts.generationDisposals).toBe(0);
          yield* TestClock.adjust(DECISION_MODEL_IDLE_UNLOAD_MILLISECONDS);
          expect(engine.counts.generationDisposals).toBe(1);
          // Generation loads per request after the unload; the next decision loads the warm model again.
          yield* runtime.generate(generateRequest);
          expect(engine.counts.generationLoads).toBe(2);
          expect(engine.counts.generationDisposals).toBe(2);
          expect(yield* decisions.decide(decideRequest('no-wait'))).toEqual({_tag: 'loading'});
          expect((yield* decisions.decide(decideRequest('wait')))._tag).toBe('answers');
          expect(engine.counts.generationLoads).toBe(3);
          expect(engine.counts.decisionContexts).toBe(2);
        }).pipe(provideTestLayer(localModelRuntimeLayer(engine.layer)));
      },
    );

    it.effect('waits for a generation on the warm model before the idle unload', () => {
      const generateGate = Deferred.makeUnsafe<void>();
      const generateStarted = Deferred.makeUnsafe<void>();
      const engine = decisionEngine({generateGate, generateStarted});
      return Effect.gen(function* () {
        const decisions = yield* LocalDecisionRuntime;
        const runtime = yield* LocalModelRuntime;
        expect((yield* decisions.decide(decideRequest('wait')))._tag).toBe('answers');
        const generation = yield* Effect.forkChild(
          runtime.generate({
            jsonSchema: {type: 'object'},
            manifest: manifestFor('generation'),
            maxTokens: 16,
            modelPath: '/models/generate.gguf',
            prompt: 'return json',
          }),
        );
        yield* Deferred.await(generateStarted);
        yield* TestClock.adjust(DECISION_MODEL_IDLE_UNLOAD_MILLISECONDS);
        expect(engine.counts.generationDisposals).toBe(0);
        yield* Deferred.succeed(generateGate, undefined);
        expect(yield* Fiber.join(generation)).toEqual({ok: true});
        yield* Effect.yieldNow;
        expect(engine.counts.generationDisposals).toBe(1);
        expect(engine.counts.generationLoads).toBe(1);
      }).pipe(provideTestLayer(localModelRuntimeLayer(engine.layer)));
    });
  });
});
