import {Array as EffectArray} from 'effect';
import {Clock, Context, Deferred, Effect, Exit, Layer, Option, Path, Scope, Semaphore} from 'effect';
import * as AiError from 'effect/ai/AiError';
import * as EmbeddingModel from 'effect/ai/EmbeddingModel';
import type {LocalModelManifest} from '../models/catalog.js';
import {
  LlamaCppEngine,
  type LlamaCppDiagnostics,
  type LlamaDecisionSession,
  type LlamaGenerationSession,
  type LlamaModelSessionLoadError,
} from './llama-cpp-engine.js';
import {LocalDecisionRuntime, type LocalDecisionRequest, type LocalDecisionResult} from './decider.js';
import {llamaEmbeddingModelLayer} from './embedding.js';
import {nodeLlamaCppEngineLayer} from './node-llama-cpp.js';
import {llamaRerankerLayer, Reranker, type RerankerShape} from './reranker.js';
import {
  llamaStructuredGeneratorLayer,
  StructuredGenerator,
  type StructuredGenerationError,
  type StructuredGenerationRequest,
} from './structured-generator.js';
import type {InferenceInterrupted, ModelSessionError, NativeRuntimeError, RerankingFailed} from './errors.js';
import type {SystemInfo} from '@threadnote/platform/system';

import type {BackgroundInferenceDeferred} from '../background/admission.js';

const EMBEDDING_BATCH_SIZE = 32;
const GENERATION_CONTEXT_MINIMUM = 2_048;
const GENERATION_CONTEXT_RESERVE = 512;
const GENERATION_CONTEXT_QUANTUM = 1_024;
const DECISION_CONTEXT_MAXIMUM = 8_192;
// Embedding traffic keeps the worker busy, so the warm decision model unloads on its own idle time.
export const DECISION_MODEL_IDLE_UNLOAD_MILLISECONDS = 5 * 60_000;

export interface LocalEmbeddingRequest {
  readonly embeddingContextPoolSize?: 1 | 2 | 4 | 8;
  readonly inputs: readonly string[];
  readonly manifest: LocalModelManifest;
  readonly modelPath: string;
}

export type LocalEmbeddingError = AiError.AiError | ModelSessionError | BackgroundInferenceDeferred;

export interface LocalRerankingRequest {
  readonly documents: readonly string[];
  readonly manifest: LocalModelManifest;
  readonly modelPath: string;
  readonly query: string;
}

export interface LocalGenerationRequest extends StructuredGenerationRequest {
  readonly manifest: LocalModelManifest;
  readonly modelPath: string;
}

export interface LocalModelRuntimeShape {
  readonly diagnostics: Effect.Effect<LlamaCppDiagnostics, NativeRuntimeError>;
  readonly embedMany: (
    request: LocalEmbeddingRequest,
  ) => Effect.Effect<readonly (readonly number[])[], LocalEmbeddingError>;
  readonly generate: (request: LocalGenerationRequest) => Effect.Effect<unknown, StructuredGenerationError>;
  readonly rerank: (
    request: LocalRerankingRequest,
  ) => Effect.Effect<readonly number[], InferenceInterrupted | RerankingFailed | ModelSessionError>;
}

/**
 * Threadnote-owned inference port. Domain code depends on this service, never
 * Effect AI or node-llama-cpp directly. Tests can replace it with a pure Layer.
 */
export class LocalModelRuntime extends Context.Service<LocalModelRuntime, LocalModelRuntimeShape>()(
  '@threadnote/inference/engine/local-model-runtime/LocalModelRuntime',
) {
  static readonly nativeLayer = localModelRuntimeLayer();
}

interface WarmGenerationModel {
  readonly decisions: LlamaDecisionSession;
  readonly generation: LlamaGenerationSession;
}

interface WarmGenerationModelEntry {
  failed: boolean;
  lastDecisionMillis: number;
  readonly ready: Deferred.Deferred<WarmGenerationModel, LlamaModelSessionLoadError>;
  unloaded: boolean;
}

type WarmGenerationModels = Map<string, WarmGenerationModelEntry>;

/** The entry of a failed load answers one more request with its error; the request after that loads again. */
function currentWarmGenerationModel(models: WarmGenerationModels, key: string) {
  const entry = models.get(key);
  if (entry?.failed) models.delete(key);
  return entry?.ready;
}

export function localModelRuntimeLayer(): Layer.Layer<
  LocalModelRuntime | LocalDecisionRuntime,
  NativeRuntimeError,
  Path.Path | SystemInfo
>;
export function localModelRuntimeLayer<R>(
  engineLayer: Layer.Layer<LlamaCppEngine, NativeRuntimeError, R>,
): Layer.Layer<LocalModelRuntime | LocalDecisionRuntime, NativeRuntimeError, R>;
export function localModelRuntimeLayer<R>(engineLayer?: Layer.Layer<LlamaCppEngine, NativeRuntimeError, R>) {
  if (engineLayer === undefined) return localModelRuntimeLayer(nodeLlamaCppEngineLayer());
  return Layer.fromBuild((_memoMap, scope) =>
    Effect.gen(function* () {
      const inferencePermits = yield* Semaphore.make(1);
      const engineRequirements = yield* Effect.context<R>();
      const engineContext: Effect.Effect<Context.Context<LlamaCppEngine>, NativeRuntimeError> = yield* Effect.cached(
        Layer.buildWithScope(engineLayer, scope).pipe(Effect.provide(engineRequirements)),
      );
      const embeddingModels = new Map<string, Effect.Effect<EmbeddingModel.EmbeddingModel, LocalEmbeddingError>>();
      const rerankers = new Map<
        string,
        Effect.Effect<RerankerShape, InferenceInterrupted | RerankingFailed | ModelSessionError>
      >();
      // A decision keeps its generation model warm; JSON generation on that model reuses it.
      const warmGenerationModels: WarmGenerationModels = new Map();
      return Context.make(LocalModelRuntime, {
        diagnostics: engineContext.pipe(Effect.map(context => Context.get(context, LlamaCppEngine).diagnostics)),
        embedMany: request =>
          inferencePermits.withPermit(embedManyNative(request, scope, engineContext, embeddingModels)),
        generate: request => {
          // Only a decision reports a failed load; generation then loads per request.
          const entry = warmGenerationModels.get(modelCacheKey(request));
          return entry === undefined || entry.failed
            ? inferencePermits.withPermit(generateNative(request, engineContext))
            : Deferred.await(entry.ready).pipe(
                Effect.flatMap(model =>
                  inferencePermits.withPermit(
                    // The idle unload holds the same permit, so the flag is current here.
                    Effect.suspend(() =>
                      entry.unloaded
                        ? generateNative(request, engineContext)
                        : model.generation.generate({...request, contextSize: localGenerationContextSize(request)}),
                    ),
                  ),
                ),
              );
        },
        rerank: request => inferencePermits.withPermit(rerankNative(request, scope, engineContext, rerankers)),
      }).pipe(
        Context.add(LocalDecisionRuntime, {
          decide: request =>
            decideNative(
              request,
              inferencePermits,
              warmGenerationModel(request, scope, engineContext, warmGenerationModels, inferencePermits),
            ),
        }),
      );
    }),
  );
}

function embedManyNative(
  request: LocalEmbeddingRequest,
  scope: Scope.Scope,
  engineContext: Effect.Effect<Context.Context<LlamaCppEngine>, NativeRuntimeError>,
  models: Map<string, Effect.Effect<EmbeddingModel.EmbeddingModel, LocalEmbeddingError>>,
) {
  const dimensions = request.manifest.dimensions;
  if (!dimensions) {
    return Effect.die(new Error(`Embedding dimensions are missing for ${request.manifest.id}.`));
  }
  const key = `${modelCacheKey(request)}\u0000embedding-contexts:${request.embeddingContextPoolSize ?? 'default'}`;
  return Effect.gen(function* () {
    let model = models.get(key);
    if (!model) {
      model = yield* Effect.cached(
        Effect.gen(function* () {
          const engine = yield* engineContext;
          const services = yield* Layer.buildWithScope(
            llamaEmbeddingModelLayer({
              contextSize: request.manifest.contextLimit,
              darwinArm64EmbeddingGpuLayers: request.manifest.runtime.darwinArm64EmbeddingGpuLayers,
              dimensions,
              ...(request.embeddingContextPoolSize === undefined
                ? {}
                : {embeddingContextPoolSize: request.embeddingContextPoolSize}),
              modelId: request.manifest.id,
              modelPath: request.modelPath,
            }),
            scope,
          ).pipe(Effect.provide(engine));
          return Context.get(services, EmbeddingModel.EmbeddingModel);
        }),
      );
      models.set(key, model);
    }
    const embedding = yield* model;
    const vectors: number[][] = [];
    for (let start = 0; start < request.inputs.length; start += EMBEDDING_BATCH_SIZE) {
      const batch = yield* embedding.embedMany(request.inputs.slice(start, start + EMBEDDING_BATCH_SIZE));
      vectors.push(...EffectArray.map(batch.embeddings, item => [...item.vector]));
    }
    return vectors;
  }).pipe(Effect.onExit(exit => (Exit.isFailure(exit) ? Effect.sync(() => models.delete(key)) : Effect.void)));
}

function rerankNative(
  request: LocalRerankingRequest,
  scope: Scope.Scope,
  engineContext: Effect.Effect<Context.Context<LlamaCppEngine>, NativeRuntimeError>,
  models: Map<string, Effect.Effect<RerankerShape, InferenceInterrupted | RerankingFailed | ModelSessionError>>,
) {
  if (request.manifest.role !== 'reranker') {
    return Effect.die(new Error(`Model ${request.manifest.id} is not a reranker.`));
  }
  const key = modelCacheKey(request);
  return Effect.gen(function* () {
    let model = models.get(key);
    if (!model) {
      model = yield* Effect.cached(
        Effect.gen(function* () {
          const engine = yield* engineContext;
          const services = yield* Layer.buildWithScope(
            llamaRerankerLayer({
              contextSize: request.manifest.contextLimit,
              modelId: request.manifest.id,
              modelPath: request.modelPath,
              ...(request.manifest.architecture === 'modern-bert'
                ? {rankingTemplate: '[CLS]{{query}}[SEP]{{document}}[SEP]'}
                : {}),
            }),
            scope,
          ).pipe(Effect.provide(engine));
          return Context.get(services, Reranker);
        }),
      );
      models.set(key, model);
    }
    const reranker = yield* model;
    return yield* reranker.rank(request.query, request.documents);
  }).pipe(Effect.onExit(exit => (Exit.isFailure(exit) ? Effect.sync(() => models.delete(key)) : Effect.void)));
}

/**
 * Start the load of a warm generation model and its decision context, or join the load in progress.
 * The load runs in the layer scope outside the inference semaphore, so the end of a request does not
 * stop it. Each call counts as a decision for the idle unload.
 */
function warmGenerationModel(
  request: LocalDecisionRequest,
  scope: Scope.Scope,
  engineContext: Effect.Effect<Context.Context<LlamaCppEngine>, NativeRuntimeError>,
  models: WarmGenerationModels,
  inferencePermits: Semaphore.Semaphore,
): Effect.Effect<Deferred.Deferred<WarmGenerationModel, LlamaModelSessionLoadError>> {
  // Uninterruptible from the map entry to the fork, so each entry gets a load that completes its Deferred.
  return Effect.flatMap(Clock.currentTimeMillis, now => {
    const key = modelCacheKey(request);
    const existing = models.get(key);
    const current = currentWarmGenerationModel(models, key);
    if (existing !== undefined && current !== undefined) {
      existing.lastDecisionMillis = now;
      return Effect.succeed(current);
    }
    const entry: WarmGenerationModelEntry = {
      failed: false,
      lastDecisionMillis: now,
      ready: Deferred.makeUnsafe<WarmGenerationModel, LlamaModelSessionLoadError>(),
      unloaded: false,
    };
    models.set(key, entry);
    return Effect.gen(function* () {
      const modelScope = yield* Scope.fork(scope);
      yield* Effect.gen(function* () {
        const engine = Context.get(yield* engineContext, LlamaCppEngine);
        const generation = yield* engine.loadGenerationSession({
          modelId: request.manifest.id,
          modelPath: request.modelPath,
        });
        // The decision context joins the model scope after the model, so it is disposed first.
        const decisions = yield* generation.loadDecisionSession({
          contextSize: Math.min(request.manifest.contextLimit, DECISION_CONTEXT_MAXIMUM),
        });
        return {decisions, generation} satisfies WarmGenerationModel;
      }).pipe(
        Effect.provideService(Scope.Scope, modelScope),
        Effect.interruptible,
        Effect.onExit(exit =>
          Exit.isFailure(exit)
            ? Scope.close(modelScope, exit).pipe(
                // One step, so a reader never sees a failed entry with an open Deferred.
                Effect.andThen(
                  Effect.sync(() => {
                    entry.failed = true;
                    Deferred.doneUnsafe(entry.ready, exit);
                  }),
                ),
              )
            : Deferred.done(entry.ready, exit).pipe(
                Effect.andThen(
                  unloadWhenIdle(entry, inferencePermits, () => {
                    if (models.get(key) === entry) models.delete(key);
                    return Scope.close(modelScope, Exit.void);
                  }).pipe(Effect.forkIn(scope)),
                ),
              ),
        ),
        Effect.forkIn(scope),
      );
      return entry.ready;
    });
  }).pipe(Effect.uninterruptible);
}

/** Unload the warm model and its decision context after the idle time from the last decision. */
function unloadWhenIdle(
  entry: WarmGenerationModelEntry,
  inferencePermits: Semaphore.Semaphore,
  unload: () => Effect.Effect<void>,
): Effect.Effect<void> {
  const idleRemaining = Effect.map(
    Clock.currentTimeMillis,
    now => entry.lastDecisionMillis + DECISION_MODEL_IDLE_UNLOAD_MILLISECONDS - now,
  );
  return Effect.gen(function* () {
    for (;;) {
      const remaining = yield* idleRemaining;
      if (remaining > 0) {
        yield* Effect.sleep(remaining);
        continue;
      }
      // The permit waits for native work on the model; a decision during that wait renews the idle time.
      const unloaded = yield* inferencePermits.withPermit(
        Effect.flatMap(idleRemaining, left => {
          if (left > 0) return Effect.succeed(false);
          entry.unloaded = true;
          return unload().pipe(Effect.as(true));
        }),
      );
      if (unloaded) return;
    }
  });
}

function decideNative(
  request: LocalDecisionRequest,
  inferencePermits: Semaphore.Semaphore,
  warmModel: Effect.Effect<Deferred.Deferred<WarmGenerationModel, LlamaModelSessionLoadError>>,
) {
  if (request.manifest.role !== 'generation') {
    return Effect.die(new Error(`Model ${request.manifest.id} is not a generation model.`));
  }
  return Effect.gen(function* () {
    const deadline = (yield* Clock.currentTimeMillis) + request.timeoutMilliseconds;
    const ready = yield* warmModel;
    if (request.mode === 'no-wait' && !(yield* Deferred.isDone(ready))) {
      return {_tag: 'loading'} satisfies LocalDecisionResult;
    }
    const loaded = yield* Deferred.await(ready).pipe(
      Effect.timeoutOption(Math.max(0, deadline - (yield* Clock.currentTimeMillis))),
    );
    if (Option.isNone(loaded)) return {_tag: 'loading'} satisfies LocalDecisionResult;
    const model = loaded.value;
    const remaining = deadline - (yield* Clock.currentTimeMillis);
    if (remaining <= 0) return {_tag: 'timeout'} satisfies LocalDecisionResult;
    // The deadline covers the wait for the semaphore and the native decisions.
    const answers = yield* inferencePermits
      .withPermit(Effect.forEach(request.items, item => model.decisions.decide(item)))
      .pipe(Effect.timeoutOption(remaining));
    return Option.isNone(answers)
      ? ({_tag: 'timeout'} satisfies LocalDecisionResult)
      : ({_tag: 'answers', items: answers.value} satisfies LocalDecisionResult);
  });
}

function generateNative(
  request: LocalGenerationRequest,
  engineContext: Effect.Effect<Context.Context<LlamaCppEngine>, NativeRuntimeError>,
) {
  if (request.manifest.role !== 'generation') {
    return Effect.die(new Error(`Model ${request.manifest.id} is not a generation model.`));
  }
  return Effect.scoped(
    Effect.gen(function* () {
      const scope = yield* Scope.Scope;
      const engine = yield* engineContext;
      const services = yield* Layer.buildWithScope(
        llamaStructuredGeneratorLayer({
          contextSize: localGenerationContextSize(request),
          modelId: request.manifest.id,
          modelPath: request.modelPath,
        }),
        scope,
      ).pipe(Effect.provide(engine));
      return yield* Context.get(services, StructuredGenerator).generate(request);
    }),
  );
}

/**
 * Allocate enough native context for the concrete request, rather than the
 * model's maximum on every small metadata enrichment. UTF-8 bytes are a
 * conservative tokenizer-independent upper bound for prompt material; larger
 * consolidation requests still receive the manifest's full context window.
 */
export function localGenerationContextSize(request: LocalGenerationRequest): number {
  const inputBytes = new TextEncoder().encode(
    EffectArray.join([request.system ?? '', request.prompt, JSON.stringify(request.jsonSchema)], '\n'),
  ).byteLength;
  const requested = roundUp(
    Math.max(GENERATION_CONTEXT_MINIMUM, inputBytes + request.maxTokens + GENERATION_CONTEXT_RESERVE),
    GENERATION_CONTEXT_QUANTUM,
  );
  return Math.min(request.manifest.contextLimit, requested);
}

function roundUp(value: number, quantum: number): number {
  return Math.ceil(value / quantum) * quantum;
}

function modelCacheKey(request: {readonly manifest: LocalModelManifest; readonly modelPath: string}): string {
  return `${request.manifest.role}\u0000${request.manifest.id}\u0000${request.manifest.sha256}\u0000${request.modelPath}`;
}
