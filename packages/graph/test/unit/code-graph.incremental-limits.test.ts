import {it as effectIt} from '@effect/vitest';
import {describe, expect, it} from 'vitest';
import {Effect} from 'effect';
import {
  CODE_GRAPH_INCREMENTAL_BASE_LIMITS,
  CODE_GRAPH_INCREMENTAL_CLOSURE_FILES_MAXIMUM,
  codeGraphIncrementalLimitsFor,
  CurrentCodeGraphIncrementalLimits,
  withCodeGraphIncrementalLimitsFor,
} from '@threadnote/graph/incremental/limits';

const MIB = 1_048_576;

describe('incremental overlay limits', () => {
  it('keeps the base limits for small or unknown repositories', () => {
    for (const graphFiles of [0, 1, 128, 512, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      expect(codeGraphIncrementalLimitsFor(graphFiles)).toBe(CODE_GRAPH_INCREMENTAL_BASE_LIMITS);
    }
    expect(codeGraphIncrementalLimitsFor(513)).toEqual(CODE_GRAPH_INCREMENTAL_BASE_LIMITS);
  });

  it('scales every limit with a quarter of the graph files', () => {
    expect(codeGraphIncrementalLimitsFor(2_000)).toEqual({
      closureFiles: 500,
      closureSourceBytes: 62.5 * MIB,
      closureCachedFactBytes: 125 * MIB,
      rewriteFiles: 500,
      rewriteSourceBytes: 62.5 * MIB,
      rewriteFactBytes: 125 * MIB,
      rewriteFactBatches: 16,
      rewriteRows: 976_562,
      foldForwardFiles: 1_000,
      foldForwardPayloadBytes: 62.5 * MIB,
      foldForwardRows: 976_562,
    });
  });

  it('caps the closure at the memory bound for large repositories', () => {
    const capped = {
      closureFiles: 800,
      closureSourceBytes: 100 * MIB,
      closureCachedFactBytes: 200 * MIB,
      rewriteFiles: 800,
      rewriteSourceBytes: 100 * MIB,
      rewriteFactBytes: 200 * MIB,
      rewriteFactBatches: 25,
      rewriteRows: 1_562_500,
      foldForwardFiles: 1_600,
      foldForwardPayloadBytes: 100 * MIB,
      foldForwardRows: 1_562_500,
    };
    expect(CODE_GRAPH_INCREMENTAL_CLOSURE_FILES_MAXIMUM).toBe(800);
    for (const graphFiles of [3_200, 4_167, 1_000_000]) {
      expect(codeGraphIncrementalLimitsFor(graphFiles)).toEqual(capped);
    }
  });

  effectIt.effect('defaults to the base limits and provides the scaled limits for one run', () =>
    Effect.gen(function* () {
      expect(yield* CurrentCodeGraphIncrementalLimits).toBe(CODE_GRAPH_INCREMENTAL_BASE_LIMITS);
      const provided = yield* Effect.service(CurrentCodeGraphIncrementalLimits).pipe(
        withCodeGraphIncrementalLimitsFor(2_000),
      );
      expect(provided.closureFiles).toBe(500);
    }),
  );
});
