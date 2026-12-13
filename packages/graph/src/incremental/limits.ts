import {Context, Effect} from 'effect';

/** Bounds that decide whether a dirty change may use the incremental overlay path. */
export interface CodeGraphIncrementalLimits {
  readonly closureFiles: number;
  readonly closureSourceBytes: number;
  readonly closureCachedFactBytes: number;
  readonly rewriteFiles: number;
  readonly rewriteSourceBytes: number;
  /** Equals one governed persistent materialization transaction for the base limits only. */
  readonly rewriteFactBytes: number;
  readonly rewriteFactBatches: number;
  readonly rewriteRows: number;
  /** Persisted rows may be carried without decoding, but stay independently bounded. */
  readonly foldForwardFiles: number;
  readonly foldForwardPayloadBytes: number;
  readonly foldForwardRows: number;
}

const MIB = 1_048_576;

export const CODE_GRAPH_INCREMENTAL_BASE_LIMITS: CodeGraphIncrementalLimits = {
  closureFiles: 128,
  closureSourceBytes: 16 * MIB,
  closureCachedFactBytes: 32 * MIB,
  rewriteFiles: 128,
  rewriteSourceBytes: 16 * MIB,
  rewriteFactBytes: 32 * MIB,
  rewriteFactBatches: 4,
  rewriteRows: 250_000,
  foldForwardFiles: 256,
  foldForwardPayloadBytes: 16 * MIB,
  foldForwardRows: 250_000,
};

/** Graph file count up to which the base limits apply unchanged. */
const BASE_LIMITS_GRAPH_FILES = 512;

/**
 * Share of the repository's graph files that one incremental closure may hold.
 * A normal monorepo pull can expand a few changed files to a large project closure.
 */
export const CODE_GRAPH_INCREMENTAL_CLOSURE_FILE_RATIO = 0.25;

/**
 * Upper bound for closure files. The overlay path holds the closure in memory at
 * about 3.6 MB RSS per closure file (measured), so 800 files is about 3 GB extra.
 */
export const CODE_GRAPH_INCREMENTAL_CLOSURE_FILES_MAXIMUM = 800;

/**
 * Scales every limit with the closure file limit. Small or unknown repositories
 * get the base limits unchanged.
 */
export function codeGraphIncrementalLimitsFor(graphFiles: number): CodeGraphIncrementalLimits {
  const base = CODE_GRAPH_INCREMENTAL_BASE_LIMITS;
  if (!Number.isFinite(graphFiles) || graphFiles <= BASE_LIMITS_GRAPH_FILES) return base;
  const closureFiles = Math.min(
    CODE_GRAPH_INCREMENTAL_CLOSURE_FILES_MAXIMUM,
    Math.max(base.closureFiles, Math.floor(CODE_GRAPH_INCREMENTAL_CLOSURE_FILE_RATIO * graphFiles)),
  );
  const scale = closureFiles / base.closureFiles;
  const scaled = (value: number) => Math.floor(value * scale);
  return {
    closureFiles,
    closureSourceBytes: scaled(base.closureSourceBytes),
    closureCachedFactBytes: scaled(base.closureCachedFactBytes),
    rewriteFiles: scaled(base.rewriteFiles),
    rewriteSourceBytes: scaled(base.rewriteSourceBytes),
    rewriteFactBytes: scaled(base.rewriteFactBytes),
    rewriteFactBatches: Math.ceil(base.rewriteFactBatches * scale),
    rewriteRows: scaled(base.rewriteRows),
    foldForwardFiles: scaled(base.foldForwardFiles),
    foldForwardPayloadBytes: scaled(base.foldForwardPayloadBytes),
    foldForwardRows: scaled(base.foldForwardRows),
  };
}

/** Limits for the current index run. One build provides one value for all of its sites. */
export const CurrentCodeGraphIncrementalLimits = Context.Reference<CodeGraphIncrementalLimits>(
  'threadnote/CodeGraphIncrementalLimits',
  {defaultValue: () => CODE_GRAPH_INCREMENTAL_BASE_LIMITS},
);

/** Provides the limits for an index run over `graphFiles` graph-eligible files. */
export const withCodeGraphIncrementalLimitsFor =
  (graphFiles: number) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    Effect.provideService(effect, CurrentCodeGraphIncrementalLimits, codeGraphIncrementalLimitsFor(graphFiles));
