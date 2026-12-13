import {Effect, type FileSystem, Option, type Path} from 'effect';
import {LocalModelCatalog} from '@threadnote/inference/models/catalog';
import {readModelSelection, selectedEmbeddingModelId} from '@threadnote/inference/models/selection';
import {LocalModelStore} from '@threadnote/inference/models/store';
import type {RuntimeConfig} from '@threadnote/workspace/config';

const pendingVectorStates: ReadonlySet<string> = new Set(['queued', 'embedding', 'deferred']);

/** Why no vectors were requested when the graph embedding model is the cause. */
export type GraphEmbeddingModelGap =
  | {readonly reason: 'no-graph-embedding-model'}
  | {readonly reason: 'graph-embedding-model-missing'; readonly modelId: string};

/**
 * The vector state at return and how to wait for it. Structural graph queries work as soon as the command returns;
 * embedding can continue in a background worker after it. When the graph embedding model is not selected or not
 * installed, no vectors are requested, so the result names that reason and the step that fixes it.
 */
export function codeGraphIndexVectors(
  policy: 'wait' | 'background' | 'off',
  semantic: {readonly state: string} | undefined,
  modelGap: GraphEmbeddingModelGap | undefined,
): {
  readonly policy: 'wait' | 'background' | 'off';
  readonly state: string;
  readonly reason?: GraphEmbeddingModelGap['reason'];
  readonly nextAction?: string;
} {
  const state = semantic?.state ?? 'not-requested';
  if (policy !== 'off' && state === 'not-requested' && modelGap !== undefined)
    return {
      policy,
      state,
      reason: modelGap.reason,
      nextAction:
        modelGap.reason === 'no-graph-embedding-model'
          ? 'Semantic vectors need a graph embedding model, and none is selected. Structure ready: graph queries work now. ' +
            'Run `threadnote repair` to install the core embedding model, then rerun with --wait-vectors.'
          : `Semantic vectors need the selected graph embedding model ${modelGap.modelId}, and it is not installed. ` +
            `Structure ready: graph queries work now. Run \`threadnote models install ${modelGap.modelId}\`, ` +
            'then rerun with --wait-vectors.',
    };
  return policy === 'background' && pendingVectorStates.has(state)
    ? {
        policy,
        state,
        nextAction:
          'Structure ready: graph queries work now. Embedding continues in the background; ' +
          'check `threadnote graph status`, or rerun with --wait-vectors to wait for vectors.',
      }
    : {policy, state};
}

/**
 * Whether the graph embedding model explains not-requested vectors: none selected, or the selected one not installed.
 * Read only when vectors came back not-requested; an unreadable selection or model store reports no gap.
 */
export const graphEmbeddingModelGap = (
  config: RuntimeConfig,
  policy: 'wait' | 'background' | 'off',
  semantic: {readonly state: string} | undefined,
): Effect.Effect<GraphEmbeddingModelGap | undefined, never, FileSystem.FileSystem | Path.Path> =>
  policy === 'off' || (semantic?.state ?? 'not-requested') !== 'not-requested'
    ? Effect.void.pipe(Effect.as(undefined))
    : Effect.gen(function* () {
        const modelId = selectedEmbeddingModelId(yield* readModelSelection(config.agentContextHome), 'graph');
        if (modelId === undefined) return {reason: 'no-graph-embedding-model'} as const;
        const catalog = yield* Effect.serviceOption(LocalModelCatalog);
        const store = yield* Effect.serviceOption(LocalModelStore);
        if (Option.isNone(catalog) || Option.isNone(store)) return undefined;
        const manifest = yield* catalog.value.get(modelId);
        const status = yield* store.value.status(config.agentContextHome, manifest);
        return status.installed && status.bytes === manifest.size
          ? undefined
          : ({reason: 'graph-embedding-model-missing', modelId} as const);
      }).pipe(Effect.orElseSucceed(() => undefined));
