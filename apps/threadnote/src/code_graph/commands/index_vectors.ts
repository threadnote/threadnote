import {Effect} from 'effect';
import {readModelSelection, selectedEmbeddingModelId} from '@threadnote/inference/models/selection';
import type {RuntimeConfig} from '@threadnote/workspace/config';

const pendingVectorStates: ReadonlySet<string> = new Set(['queued', 'embedding', 'deferred']);

/**
 * The vector state at return and how to wait for it. Structural graph queries work as soon as the command returns;
 * embedding can continue in a background worker after it. Without a graph embedding model no vectors are requested,
 * so the result names that reason and the repair step.
 */
export function codeGraphIndexVectors(
  policy: 'wait' | 'background' | 'off',
  semantic: {readonly state: string} | undefined,
  graphModelSelected = true,
): {
  readonly policy: 'wait' | 'background' | 'off';
  readonly state: string;
  readonly reason?: 'no-graph-embedding-model';
  readonly nextAction?: string;
} {
  const state = semantic?.state ?? 'not-requested';
  if (policy !== 'off' && state === 'not-requested' && !graphModelSelected)
    return {
      policy,
      state,
      reason: 'no-graph-embedding-model',
      nextAction:
        'Semantic vectors need a graph embedding model, and none is selected. Structure ready: graph queries work now. ' +
        'Run `threadnote repair` to install the core embedding model, then rerun with --wait-vectors.',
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

/** Whether a graph embedding model is selected; read only when vectors came back not-requested. */
export const graphEmbeddingModelSelected = (
  config: RuntimeConfig,
  policy: 'wait' | 'background' | 'off',
  semantic: {readonly state: string} | undefined,
) =>
  policy === 'off' || (semantic?.state ?? 'not-requested') !== 'not-requested'
    ? Effect.succeed(true)
    : readModelSelection(config.agentContextHome).pipe(
        Effect.map(selection => selectedEmbeddingModelId(selection, 'graph') !== undefined),
        Effect.orElseSucceed(() => true),
      );
