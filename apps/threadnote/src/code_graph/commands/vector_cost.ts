import {Effect} from 'effect';
import {formatCodeGraphStatusDuration} from '@threadnote/graph/status/render';
import {CODE_GRAPH_VECTORS_DECLINED_REASON} from '@threadnote/graph/vector/demand';
import {formatBytes} from '../materialization_output.js';

/** At or above this many symbols, setup and `threadnote graph index` ask before building symbol vectors. */
export const LARGE_REPOSITORY_SYMBOL_THRESHOLD = 100_000;
/** Estimated local embedding throughput in symbols per second; the time is a rough estimate, not a measurement. */
export const ESTIMATED_EMBEDDED_SYMBOLS_PER_SECOND = 60;
/** Bytes per stored vector component (float32). */
export const VECTOR_BYTES_PER_FLOAT = 4;
/** Estimated per-symbol row, key and index overhead of a stored vector. */
export const VECTOR_ROW_OVERHEAD_BYTES = 256;
/** Dimensions assumed for the estimate when the graph embedding model is not selected or not readable. */
export const FALLBACK_VECTOR_DIMENSIONS = 768;
/** The command that builds symbol vectors after a skip. */
export const BUILD_SYMBOL_VECTORS_COMMAND = 'threadnote graph index --wait-vectors';

export interface SymbolVectorCostEstimate {
  readonly symbolCount: number;
  readonly dimensions: number;
  readonly estimatedSeconds: number;
  readonly estimatedBytes: number;
}

/** time = symbols / rate; disk = symbols * (dimensions * bytes per float + row overhead). */
export function estimateSymbolVectorCost(symbolCount: number, dimensions?: number): SymbolVectorCostEstimate {
  const symbols = Math.max(0, Math.floor(symbolCount));
  const width = dimensions !== undefined && dimensions > 0 ? dimensions : FALLBACK_VECTOR_DIMENSIONS;
  return {
    symbolCount: symbols,
    dimensions: width,
    estimatedSeconds: Math.ceil(symbols / ESTIMATED_EMBEDDED_SYMBOLS_PER_SECOND),
    estimatedBytes: symbols * (width * VECTOR_BYTES_PER_FLOAT + VECTOR_ROW_OVERHEAD_BYTES),
  };
}

export function formatSymbolVectorCost(estimate: SymbolVectorCostEstimate): string {
  return (
    `Large repository: ${estimate.symbolCount.toLocaleString('en-US')} symbols ` +
    `(threshold ${LARGE_REPOSITORY_SYMBOL_THRESHOLD.toLocaleString('en-US')}). Symbol vectors: ` +
    `estimated time about ${formatCodeGraphStatusDuration(estimate.estimatedSeconds * 1_000)}, ` +
    `estimated disk about ${formatBytes(estimate.estimatedBytes)} (${estimate.dimensions}-dimension vectors; estimates).`
  );
}

/** The next step printed whenever symbol vectors are absent because they were skipped. */
export const SYMBOL_VECTORS_SKIPPED_NEXT_ACTION =
  'Symbol vectors absent: structural graph queries work now; semantic vector ranking is off. ' +
  `Build symbol vectors with \`${BUILD_SYMBOL_VECTORS_COMMAND}\`.`;

/**
 * `wait` is --wait-vectors, `off` is --no-vectors, `background` is an explicit --background-vectors (the refresh
 * child route); `default` (no flag) applies the large-repository gate.
 */
export type SymbolVectorRequest = 'wait' | 'off' | 'background' | 'default';

export type SymbolVectorGateDecision =
  | {readonly kind: 'explicit'}
  | {readonly kind: 'small'}
  | {readonly kind: 'already-requested'}
  | {readonly kind: 'previously-declined'; readonly estimate: SymbolVectorCostEstimate}
  | {readonly kind: 'ask'; readonly estimate: SymbolVectorCostEstimate}
  | {readonly kind: 'skip'; readonly estimate: SymbolVectorCostEstimate};

/**
 * The gate decision after structural promotion. Explicit flags and small repositories never ask. Vectors that are
 * already present or queued need no question. A recorded decline is kept without asking again.
 */
export function decideSymbolVectorGate(input: {
  readonly request: SymbolVectorRequest;
  readonly symbolCount: number;
  readonly semantic?: {readonly state: string; readonly reason?: string};
  readonly interactive: boolean;
  readonly dimensions?: number;
}): SymbolVectorGateDecision {
  if (input.request !== 'default') return {kind: 'explicit'};
  if (input.symbolCount < LARGE_REPOSITORY_SYMBOL_THRESHOLD) return {kind: 'small'};
  const state = input.semantic?.state ?? 'not-requested';
  if (state !== 'not-requested') return {kind: 'already-requested'};
  const estimate = estimateSymbolVectorCost(input.symbolCount, input.dimensions);
  if (input.semantic?.reason === CODE_GRAPH_VECTORS_DECLINED_REASON) return {kind: 'previously-declined', estimate};
  return input.interactive ? {kind: 'ask', estimate} : {kind: 'skip', estimate};
}

export type SymbolVectorGateOutcome =
  | {readonly kind: 'explicit' | 'small' | 'already-requested'}
  | {readonly kind: 'accepted'; readonly estimate: SymbolVectorCostEstimate; readonly requested: boolean}
  | {
      readonly kind: 'declined';
      readonly estimate: SymbolVectorCostEstimate;
      readonly asked: boolean;
      readonly persisted: boolean;
    }
  | {readonly kind: 'previously-declined'; readonly estimate: SymbolVectorCostEstimate};

export interface SymbolVectorGateDependencies<RAsk, RChoose, RLog> {
  /** Asks the person; true builds symbol vectors. Called only on an interactive terminal. */
  readonly ask: (question: string) => Effect.Effect<boolean, unknown, RAsk>;
  /** Persists the choice for the view; false when it could not be recorded. */
  readonly choose: (choice: 'decline' | 'request') => Effect.Effect<boolean, unknown, RChoose>;
  readonly log: (line: string) => Effect.Effect<void, never, RLog>;
}

export const SYMBOL_VECTOR_GATE_QUESTION = 'Build symbol vectors in the background now? [y/N] ';

/** Shows the count and estimates before any vector work, then asks, skips, or keeps a recorded decline. */
export const runSymbolVectorGate = <RAsk, RChoose, RLog>(
  decision: SymbolVectorGateDecision,
  dependencies: SymbolVectorGateDependencies<RAsk, RChoose, RLog>,
): Effect.Effect<SymbolVectorGateOutcome, never, RAsk | RChoose | RLog> =>
  Effect.gen(function* () {
    if (decision.kind === 'explicit' || decision.kind === 'small' || decision.kind === 'already-requested')
      return {kind: decision.kind};
    const {estimate} = decision;
    if (decision.kind === 'previously-declined') {
      yield* dependencies.log(
        `Symbol vectors skipped earlier for this large repository (${estimate.symbolCount.toLocaleString('en-US')} symbols). ` +
          SYMBOL_VECTORS_SKIPPED_NEXT_ACTION,
      );
      return {kind: 'previously-declined', estimate};
    }
    yield* dependencies.log(formatSymbolVectorCost(estimate));
    const asked = decision.kind === 'ask';
    const accepted = asked
      ? yield* dependencies.ask(SYMBOL_VECTOR_GATE_QUESTION).pipe(Effect.orElseSucceed(() => false))
      : false;
    if (accepted) {
      const requested = yield* dependencies.choose('request').pipe(Effect.orElseSucceed(() => false));
      yield* dependencies.log(
        requested
          ? 'Symbol vectors requested: embedding continues in the background; check `threadnote graph status`.'
          : `Symbol vectors could not be requested now. Run \`${BUILD_SYMBOL_VECTORS_COMMAND}\` to build them.`,
      );
      return {kind: 'accepted', estimate, requested};
    }
    const persisted = yield* dependencies.choose('decline').pipe(Effect.orElseSucceed(() => false));
    yield* dependencies.log(
      `Symbol vectors skipped${asked ? '' : ' (no interactive terminal)'}` +
        `${persisted ? '; background refresh will not build them' : ''}. ${SYMBOL_VECTORS_SKIPPED_NEXT_ACTION}`,
    );
    return {kind: 'declined', estimate, asked, persisted};
  });
