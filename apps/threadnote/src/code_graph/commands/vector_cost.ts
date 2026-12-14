import {Effect} from 'effect';
import {formatCodeGraphStatusDuration} from '@threadnote/graph/status/render';
import {
  CODE_GRAPH_VECTORS_DECLINED_REASON,
  CODE_GRAPH_VECTORS_DEFERRED_REASON,
  isCodeGraphVectorsDeclinedReason,
} from '@threadnote/graph/vector/demand';
import {formatBytes} from '../materialization_output.js';

/** At or above this many symbols, setup and `threadnote graph index` ask before building symbol vectors. */
export const LARGE_REPOSITORY_SYMBOL_THRESHOLD = 100_000;
/** Estimated local embedding throughput in symbols per second; the time is a rough estimate, not a measurement. */
const ESTIMATED_EMBEDDED_SYMBOLS_PER_SECOND = 60;
/** Bytes per stored vector component (float32). */
const VECTOR_BYTES_PER_FLOAT = 4;
/** Estimated per-symbol row, key and index overhead of a stored vector. */
const VECTOR_ROW_OVERHEAD_BYTES = 256;
/** Dimensions assumed for the estimate when the graph embedding model is not selected or not readable. */
const FALLBACK_VECTOR_DIMENSIONS = 768;
/** The command that builds symbol vectors after a skip. */
export const BUILD_SYMBOL_VECTORS_COMMAND = 'threadnote graph index --wait-vectors';
const SYMBOL_VECTOR_GATE_QUESTION = 'Build symbol vectors in the background now? [y/N] ';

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

function formatSymbolVectorCost(estimate: SymbolVectorCostEstimate): string {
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
  | {readonly kind: 'unchanged'}
  | {readonly kind: 'ask' | 'skip'; readonly estimate: SymbolVectorCostEstimate}
  | {
      readonly kind: 'previously-declined';
      readonly estimate: SymbolVectorCostEstimate;
      /** The recorded decline reason, kept as is. */
      readonly reason: string;
    };

/**
 * The gate decision after structural promotion. --wait-vectors builds the vectors, so it never gates. A recorded
 * decline is reported at any size. An unflagged run on a terminal asks again for a large repository only when the
 * decline was automatic (a run without a terminal); a person's own refusal stays declined silently. The ask shows
 * the cost; a refusal records a person decline, an accepted answer requests the vectors.
 * Otherwise only an unflagged large repository without vector demand asks (on a terminal) or skips; every other
 * case keeps the current behavior.
 */
export function decideSymbolVectorGate(input: {
  readonly request: SymbolVectorRequest;
  readonly symbolCount: number;
  readonly semantic?: {readonly state: string; readonly reason?: string};
  readonly interactive: boolean;
  readonly dimensions?: number;
}): SymbolVectorGateDecision {
  if (input.request === 'wait') return {kind: 'unchanged'};
  const estimate = estimateSymbolVectorCost(input.symbolCount, input.dimensions);
  const recorded = input.semantic?.reason;
  if (recorded !== undefined && isCodeGraphVectorsDeclinedReason(recorded))
    return recorded === CODE_GRAPH_VECTORS_DEFERRED_REASON &&
      input.request === 'default' &&
      input.interactive &&
      input.symbolCount >= LARGE_REPOSITORY_SYMBOL_THRESHOLD
      ? {kind: 'ask', estimate}
      : {kind: 'previously-declined', estimate, reason: recorded};
  if (
    input.request !== 'default' ||
    input.symbolCount < LARGE_REPOSITORY_SYMBOL_THRESHOLD ||
    (input.semantic?.state ?? 'not-requested') !== 'not-requested'
  )
    return {kind: 'unchanged'};
  return input.interactive ? {kind: 'ask', estimate} : {kind: 'skip', estimate};
}

export type SymbolVectorGateOutcome =
  | {readonly kind: 'unchanged'}
  | {readonly kind: 'declined'; readonly estimate: SymbolVectorCostEstimate; readonly reason: string}
  | {readonly kind: 'accepted'; readonly estimate: SymbolVectorCostEstimate; readonly requested: boolean};

/**
 * Shows the count and estimates before any vector work, then asks or skips. A refusal at the prompt persists a person
 * decline and a skip without a terminal persists an automatic one; the caller
 * prints the build command once, from the outcome.
 */
export const runSymbolVectorGate = <RAsk, RChoose, RLog>(
  decision: SymbolVectorGateDecision,
  dependencies: {
    /** Asks the person; true builds symbol vectors. Called only on an interactive terminal. */
    readonly ask: (question: string) => Effect.Effect<boolean, unknown, RAsk>;
    /** Persists the choice for the view; false when it could not be recorded. */
    readonly choose: (choice: 'decline' | 'defer' | 'request') => Effect.Effect<boolean, never, RChoose>;
    readonly log: (line: string) => Effect.Effect<void, never, RLog>;
  },
): Effect.Effect<SymbolVectorGateOutcome, never, RAsk | RChoose | RLog> =>
  Effect.gen(function* () {
    if (decision.kind === 'unchanged') return decision;
    const {estimate} = decision;
    if (decision.kind === 'previously-declined') return {kind: 'declined', estimate, reason: decision.reason};
    yield* dependencies.log(formatSymbolVectorCost(estimate));
    if (decision.kind === 'skip') yield* dependencies.log('Symbol vectors skipped: no interactive terminal.');
    const accepted =
      decision.kind === 'ask' &&
      (yield* dependencies.ask(SYMBOL_VECTOR_GATE_QUESTION).pipe(Effect.orElseSucceed(() => false)));
    if (accepted) {
      const requested = yield* dependencies.choose('request');
      return {kind: 'accepted', estimate, requested};
    }
    const automatic = decision.kind === 'skip';
    yield* dependencies.choose(automatic ? 'defer' : 'decline');
    return {
      kind: 'declined',
      estimate,
      reason: automatic ? CODE_GRAPH_VECTORS_DEFERRED_REASON : CODE_GRAPH_VECTORS_DECLINED_REASON,
    };
  });
