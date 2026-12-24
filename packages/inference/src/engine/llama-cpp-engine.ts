import {Context, Effect, Scope} from 'effect';
import type {
  EmbeddingFailed,
  InferenceInterrupted,
  InsufficientMemory,
  ModelLoadFailed,
  ModelNotInstalled,
  NativeRuntimeError,
  GenerationFailed,
  InvalidModelOutput,
  RerankingFailed,
} from './errors.js';
import type {LocalDecisionAnswers, LocalDecisionItem} from './decider.js';

/** An embedding context of at most this many tokens needs little memory, and one CPU thread embeds a full input fast. */
const SMALL_EMBEDDING_CONTEXT_TOKENS = 512;

export function isSmallEmbeddingContext(tokens: number | undefined): boolean {
  return tokens !== undefined && tokens <= SMALL_EMBEDDING_CONTEXT_TOKENS;
}

export interface LocalModelLoadOptions {
  readonly contextSize?: number;
  readonly darwinArm64EmbeddingGpuLayers?: number;
  readonly embeddingContextPoolSize?: 1 | 2 | 4 | 8;
  readonly modelId: string;
  readonly modelPath: string;
  readonly rankingTemplate?: string;
}

export interface LlamaCppDiagnostics {
  readonly backend: string;
  readonly buildType: 'localBuild' | 'prebuilt';
  readonly cpuMathCores: number;
  readonly embeddingContextPlan?: {
    readonly effectiveContexts: number;
    readonly modelGpuLayers?: number;
    readonly requestedContexts: number;
    readonly threadCounts: readonly number[];
  };
}

export interface LlamaEmbeddingSession {
  readonly dimensions: number;
  readonly embedMany: (
    inputs: readonly string[],
  ) => Effect.Effect<readonly (readonly number[])[], EmbeddingFailed | InferenceInterrupted>;
  readonly modelId: string;
}

export interface LlamaRankingSession {
  readonly modelId: string;
  readonly rank: (
    query: string,
    documents: readonly string[],
  ) => Effect.Effect<readonly number[], InferenceInterrupted | RerankingFailed>;
}

export interface GenerationSampling {
  readonly temperature: number;
  readonly topP: number;
  readonly topK: number;
}

export interface LlamaStructuredGenerationRequest {
  /** Context size for this request; the load option applies when it is absent. */
  readonly contextSize?: number;
  readonly jsonSchema: Readonly<Record<string, unknown>>;
  readonly maxTokens: number;
  readonly prompt: string;
  readonly sampling?: GenerationSampling;
  readonly seed?: number;
  readonly system?: string;
}

export interface LlamaDecisionSession {
  /** Interruption stops the native decision; the session stays usable. */
  readonly decide: (
    item: LocalDecisionItem,
  ) => Effect.Effect<LocalDecisionAnswers, GenerationFailed | InferenceInterrupted>;
}

export interface LlamaGenerationSession {
  readonly generate: (
    request: LlamaStructuredGenerationRequest,
  ) => Effect.Effect<unknown, GenerationFailed | InferenceInterrupted | InvalidModelOutput>;
  /** A warm decision context on the model of this session; the scope disposes it before the model. */
  readonly loadDecisionSession: (options: {
    readonly contextSize: number;
  }) => Effect.Effect<LlamaDecisionSession, LlamaModelSessionLoadError, Scope.Scope>;
  readonly modelId: string;
}

export type LlamaModelSessionLoadError = InsufficientMemory | ModelLoadFailed | ModelNotInstalled | NativeRuntimeError;

export interface LlamaCppEngineShape {
  readonly diagnostics: LlamaCppDiagnostics;
  readonly loadEmbeddingSession: (
    options: LocalModelLoadOptions & {readonly dimensions: number},
  ) => Effect.Effect<LlamaEmbeddingSession, LlamaModelSessionLoadError, Scope.Scope>;
  readonly loadGenerationSession: (
    options: LocalModelLoadOptions,
  ) => Effect.Effect<LlamaGenerationSession, LlamaModelSessionLoadError, Scope.Scope>;
  readonly loadRankingSession: (
    options: LocalModelLoadOptions,
  ) => Effect.Effect<LlamaRankingSession, LlamaModelSessionLoadError, Scope.Scope>;
}

export class LlamaCppEngine extends Context.Service<LlamaCppEngine, LlamaCppEngineShape>()(
  '@threadnote/inference/engine/llama-cpp-engine/LlamaCppEngine',
) {}
