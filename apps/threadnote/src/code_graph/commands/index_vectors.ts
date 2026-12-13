import {Effect, FileSystem, Option, Path} from 'effect';
import {codeGraphLayout} from '@threadnote/graph/layout';
import type {CodeGraphIndexSummary} from '@threadnote/graph/types';
import {CODE_GRAPH_VECTORS_DECLINED_REASON} from '@threadnote/graph/vector/demand';
import {applyCodeGraphVectorChoice} from '@threadnote/graph/vector/opt_out';
import {promptForConfirmation} from '../../cli_ui.js';
import {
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
export const selectedGraphEmbeddingDimensions = (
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

/** Runs the large-repository gate after promotion; --wait-vectors first clears a recorded decline. */
export const applyCodeGraphIndexVectorGate = Effect.fn('codeGraph.command.indexVectorGate')(function* (
  config: RuntimeConfig,
  input: {
    readonly summary: CodeGraphIndexSummary;
    readonly vectorRequest: SymbolVectorRequest;
    readonly interactive: boolean;
    readonly log: (line: string) => Effect.Effect<void>;
  },
) {
  const {summary} = input;
  const layout = codeGraphLayout(
    yield* Path.Path,
    config.agentContextHome,
    summary.identity.checkoutId,
    summary.identity.worktreeId,
    summary.snapshot.scopeId,
  );
  const choose = (choice: 'decline' | 'request' | 'clear') =>
    applyCodeGraphVectorChoice({threadnoteHome: config.agentContextHome, layout, choice}).pipe(
      Effect.orElseSucceed(() => false),
    );
  // An explicit vector build clears a recorded decline, so background refresh maintains the vectors again.
  if (input.vectorRequest === 'wait') yield* choose('clear');
  const decision = decideSymbolVectorGate({
    request: input.vectorRequest,
    symbolCount: summary.snapshot.symbolCount,
    ...(summary.semantic === undefined ? {} : {semantic: summary.semantic}),
    interactive: input.interactive,
    dimensions:
      summary.snapshot.symbolCount >= LARGE_REPOSITORY_SYMBOL_THRESHOLD
        ? yield* selectedGraphEmbeddingDimensions(config)
        : undefined,
  });
  return yield* runSymbolVectorGate(decision, {
    ask: question => promptForConfirmation(question, false),
    choose,
    log: input.log,
  });
});

export const vectorsSkippedByGate = (gate: SymbolVectorGateOutcome) =>
  gate.kind === 'declined' || gate.kind === 'previously-declined';

/** The semantic state after the gate: an accepted request is queued; a skip is not requested and says why. */
export function summaryAfterVectorGate(
  summary: CodeGraphIndexSummary,
  gate: SymbolVectorGateOutcome,
): CodeGraphIndexSummary {
  if (gate.kind === 'accepted' && gate.requested)
    return {...summary, semantic: {state: 'queued', snapshotId: summary.snapshot.id}};
  if (vectorsSkippedByGate(gate))
    return {
      ...summary,
      semantic: {state: 'not-requested', snapshotId: summary.snapshot.id, reason: CODE_GRAPH_VECTORS_DECLINED_REASON},
    };
  return summary;
}

/** JSON vectors with the gate's reason, estimates and the build command when vectors were skipped. */
export function vectorsAfterGate(vectors: ReturnType<typeof codeGraphIndexVectors>, gate: SymbolVectorGateOutcome) {
  if (gate.kind !== 'declined' && gate.kind !== 'previously-declined' && gate.kind !== 'accepted') return vectors;
  const estimate = {
    symbolCount: gate.estimate.symbolCount,
    estimatedSeconds: gate.estimate.estimatedSeconds,
    estimatedBytes: gate.estimate.estimatedBytes,
    dimensions: gate.estimate.dimensions,
  };
  return gate.kind === 'accepted'
    ? {...vectors, largeRepository: {...estimate, decision: 'accepted' as const}}
    : {
        policy: vectors.policy,
        state: 'not-requested',
        reason: CODE_GRAPH_VECTORS_DECLINED_REASON,
        nextAction: SYMBOL_VECTORS_SKIPPED_NEXT_ACTION,
        largeRepository: {
          ...estimate,
          decision: gate.kind === 'previously-declined' ? ('previously-declined' as const) : ('declined' as const),
          ...(gate.kind === 'declined' ? {asked: gate.asked, persisted: gate.persisted} : {}),
        },
      };
}

/** Gate, semantic state and vectors report of one index run; `printNextAction` is false when the gate printed it. */
export const codeGraphIndexVectorOutcome = Effect.fn('codeGraph.command.indexVectorOutcome')(function* (
  config: RuntimeConfig,
  input: {
    readonly indexed: CodeGraphIndexSummary;
    readonly vectorRequest: SymbolVectorRequest;
    readonly vectorPolicy: 'wait' | 'background' | 'off';
    readonly interactive: boolean;
    readonly log: (line: string) => Effect.Effect<void>;
  },
) {
  const gate = yield* applyCodeGraphIndexVectorGate(config, {...input, summary: input.indexed});
  const summary = summaryAfterVectorGate(input.indexed, gate);
  const vectors = vectorsAfterGate(
    codeGraphIndexVectors(
      input.vectorPolicy,
      summary.semantic,
      yield* graphEmbeddingModelGap(config, input.vectorPolicy, summary.semantic),
    ),
    gate,
  );
  return {summary, vectors, printNextAction: !vectorsSkippedByGate(gate)};
});

/** The status line suffix of skipped symbol vectors: they are absent, and how to build them. */
export const symbolVectorsAbsentSuffix = (semantic: {readonly state: string; readonly reason?: string}) =>
  semantic.state === 'not-requested' && semantic.reason === CODE_GRAPH_VECTORS_DECLINED_REASON
    ? `. ${SYMBOL_VECTORS_SKIPPED_NEXT_ACTION}`
    : '';
