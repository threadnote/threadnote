import {Effect, FileSystem, Option, Path} from 'effect';
import {codeGraphLayout} from '@threadnote/graph/layout';
import type {CodeGraphIndexSummary} from '@threadnote/graph/types';
import {CODE_GRAPH_VECTORS_DECLINED_REASON} from '@threadnote/graph/vector/demand';
import {applyCodeGraphVectorChoice} from '@threadnote/graph/vector/worker';
import {CODE_GRAPH_ISOLATED_BUILDER_ENV} from '@threadnote/graph/scope/routing';
import {SystemInfo} from '@threadnote/platform/system';
import {promptForConfirmation} from '../../cli_ui.js';
import {
  BUILD_SYMBOL_VECTORS_COMMAND,
  decideSymbolVectorGate,
  LARGE_REPOSITORY_SYMBOL_THRESHOLD,
  runSymbolVectorGate,
  SYMBOL_VECTORS_SKIPPED_NEXT_ACTION,
  type SymbolVectorGateOutcome,
  type SymbolVectorRequest,
} from './vector_cost.js';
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

/** Dimensions of the selected graph embedding model for the vector cost estimate; undefined when not readable. */
const selectedGraphEmbeddingDimensions = (
  config: RuntimeConfig,
): Effect.Effect<number | undefined, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const modelId = selectedEmbeddingModelId(yield* readModelSelection(config.agentContextHome), 'graph');
    const catalog = yield* Effect.serviceOption(LocalModelCatalog);
    if (modelId === undefined || Option.isNone(catalog)) return undefined;
    return (yield* catalog.value.get(modelId)).dimensions;
  }).pipe(Effect.orElseSucceed(() => undefined));

/**
 * The vector request from the index flags. --no-vectors wins over --wait-vectors. An explicit --background-vectors
 * (the refresh child route) keeps the ungated background policy. Without a flag, a large repository is promoted
 * without new vector demand so the gate can ask before any vector work; setup stays structural-only below it.
 */
export function codeGraphIndexVectorRequest(options: {
  readonly noVectors?: boolean;
  readonly waitVectors?: boolean;
  readonly backgroundVectors?: boolean;
  readonly structuralBelowVectorThreshold?: boolean;
}) {
  const vectorRequest: SymbolVectorRequest =
    options.noVectors === true
      ? 'off'
      : options.waitVectors === true
        ? 'wait'
        : options.backgroundVectors === true
          ? 'background'
          : 'default';
  const vectorPolicy: 'wait' | 'background' | 'off' =
    vectorRequest !== 'default'
      ? vectorRequest
      : options.structuralBelowVectorThreshold === true
        ? 'off'
        : 'background';
  const deferVectors: {readonly deferVectorsAtSymbolCount?: number} =
    vectorRequest === 'default' && vectorPolicy === 'background'
      ? {deferVectorsAtSymbolCount: LARGE_REPOSITORY_SYMBOL_THRESHOLD}
      : {};
  return {vectorRequest, vectorPolicy, deferVectors} as const;
}

/** The semantic state after the gate: an accepted request is queued; a skip is not requested and says why. */
function summaryAfterVectorGate(
  summary: CodeGraphIndexSummary,
  gate: SymbolVectorGateOutcome,
  byPerson: boolean,
): CodeGraphIndexSummary {
  if (gate.kind === 'accepted' && gate.requested)
    return {...summary, semantic: {state: 'queued', snapshotId: summary.snapshot.id}};
  if (gate.kind === 'declined')
    return {
      ...summary,
      semantic: {
        state: 'not-requested',
        snapshotId: summary.snapshot.id,
        reason: CODE_GRAPH_VECTORS_DECLINED_REASON,
        ...(byPerson ? {declinedBy: 'person' as const} : {}),
      },
    };
  return summary;
}

/** The vectors report with the gate's reason, next step and estimate; the build command appears only here. */
function vectorsAfterGate(
  vectors: ReturnType<typeof codeGraphIndexVectors>,
  gate: SymbolVectorGateOutcome,
  byPerson: boolean,
) {
  if (gate.kind === 'unchanged') return vectors;
  const {symbolCount, estimatedSeconds, estimatedBytes, dimensions} = gate.estimate;
  const estimate = {symbolCount, estimatedSeconds, estimatedBytes, dimensions};
  if (gate.kind === 'declined')
    return {
      policy: vectors.policy,
      state: 'not-requested',
      reason: CODE_GRAPH_VECTORS_DECLINED_REASON,
      ...(byPerson ? {declinedBy: 'person' as const} : {}),
      nextAction: SYMBOL_VECTORS_SKIPPED_NEXT_ACTION,
      estimate,
    };
  return gate.requested
    ? {...vectors, estimate}
    : {
        ...vectors,
        nextAction: `Symbol vectors could not be requested now. Run \`${BUILD_SYMBOL_VECTORS_COMMAND}\` to build them.`,
        estimate,
      };
}

/**
 * Runs the large-repository gate after promotion and returns the semantic state and vectors report. Only a user's
 * --wait-vectors clears a recorded decline; an isolated builder child (manager or refresh) never does. The question
 * is asked only on an interactive terminal outside JSON output.
 */
export const codeGraphIndexVectorOutcome = Effect.fn('codeGraph.command.indexVectorOutcome')(function* (
  config: RuntimeConfig,
  input: {
    readonly indexed: CodeGraphIndexSummary;
    readonly vectorRequest: SymbolVectorRequest;
    readonly vectorPolicy: 'wait' | 'background' | 'off';
    readonly json: boolean;
    readonly log: (line: string) => Effect.Effect<void>;
  },
) {
  const {indexed} = input;
  const system = yield* SystemInfo;
  const layout = codeGraphLayout(
    yield* Path.Path,
    config.agentContextHome,
    indexed.identity.checkoutId,
    indexed.identity.worktreeId,
    indexed.snapshot.scopeId,
  );
  const choose = (choice: 'decline' | 'decline-by-person' | 'request' | 'clear') =>
    applyCodeGraphVectorChoice({threadnoteHome: config.agentContextHome, layout, choice}).pipe(
      Effect.orElseSucceed(() => false),
    );
  if (input.vectorRequest === 'wait' && system.environment()[CODE_GRAPH_ISOLATED_BUILDER_ENV] !== '1')
    yield* choose('clear');
  const gate = yield* runSymbolVectorGate(
    decideSymbolVectorGate({
      request: input.vectorRequest,
      symbolCount: indexed.snapshot.symbolCount,
      ...(indexed.semantic === undefined ? {} : {semantic: indexed.semantic}),
      interactive: !input.json && system.stdinIsTTY && system.stdoutIsTTY,
      dimensions:
        indexed.snapshot.symbolCount >= LARGE_REPOSITORY_SYMBOL_THRESHOLD ||
        indexed.semantic?.reason === CODE_GRAPH_VECTORS_DECLINED_REASON
          ? yield* selectedGraphEmbeddingDimensions(config)
          : undefined,
    }),
    {ask: question => promptForConfirmation(question, false), choose, log: input.log},
  );
  const byPerson = gate.kind === 'declined' && (gate.byPerson === true || indexed.semantic?.declinedBy === 'person');
  const summary = summaryAfterVectorGate(indexed, gate, byPerson);
  const vectors = vectorsAfterGate(
    codeGraphIndexVectors(
      input.vectorPolicy,
      summary.semantic,
      yield* graphEmbeddingModelGap(config, input.vectorPolicy, summary.semantic),
    ),
    gate,
    byPerson,
  );
  return {summary, vectors};
});

/** The status line suffix of skipped symbol vectors: they are absent, and how to build them. */
export const symbolVectorsAbsentSuffix = (semantic: {readonly state: string; readonly reason?: string}) =>
  semantic.state === 'not-requested' && semantic.reason === CODE_GRAPH_VECTORS_DECLINED_REASON
    ? `. ${SYMBOL_VECTORS_SKIPPED_NEXT_ACTION}`
    : '';
