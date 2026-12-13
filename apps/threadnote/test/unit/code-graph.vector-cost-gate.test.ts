import {it as effectIt} from '@effect/vitest';
import {Effect} from 'effect';
import {describe, expect, it} from 'vitest';
import {
  decideSymbolVectorGate,
  estimateSymbolVectorCost,
  LARGE_REPOSITORY_SYMBOL_THRESHOLD,
  runSymbolVectorGate,
  type SymbolVectorRequest,
} from '@threadnote/threadnote/code_graph/commands/vector_cost';

const LARGE = 900_000;

/** Runs the gate with an injected answer and records log lines, questions and persisted choices in order. */
const gate = (
  answer: boolean,
  input: {
    readonly request?: SymbolVectorRequest;
    readonly symbolCount?: number;
    readonly interactive: boolean;
    readonly semantic?: {readonly state: string; readonly reason?: string};
  },
) => {
  const events: string[] = [];
  return runSymbolVectorGate(
    decideSymbolVectorGate({
      request: input.request ?? 'default',
      symbolCount: input.symbolCount ?? LARGE,
      semantic: input.semantic ?? {state: 'not-requested'},
      interactive: input.interactive,
      dimensions: 768,
    }),
    {
      ask: () => Effect.sync(() => events.push('ask')).pipe(Effect.as(answer)),
      choose: choice => Effect.sync(() => events.push(`choose:${choice}`)).pipe(Effect.as(true)),
      log: line => Effect.sync(() => void events.push(`log:${line}`)),
    },
  ).pipe(Effect.map(outcome => ({outcome, events})));
};

describe('large repository symbol vector gate', () => {
  it('estimates time from the symbol rate and disk from the model dimensions', () => {
    const estimate = estimateSymbolVectorCost(LARGE, 768);
    expect(LARGE_REPOSITORY_SYMBOL_THRESHOLD).toBe(100_000);
    expect(estimate.estimatedSeconds).toBeGreaterThan(0);
    expect(estimate.estimatedBytes).toBeGreaterThan(LARGE * 768 * 4);
    expect(estimateSymbolVectorCost(LARGE, 384).estimatedBytes).toBeLessThan(estimate.estimatedBytes);
  });

  effectIt.effect('on a terminal shows the count and estimates, then asks before any vector work', () =>
    Effect.gen(function* () {
      const declined = yield* gate(false, {interactive: true});
      expect(declined.outcome.kind).toBe('declined');
      expect(declined.events).toHaveLength(3);
      expect(declined.events[0]).toContain('900,000 symbols');
      expect(declined.events[0]).toContain('estimated time about');
      expect(declined.events[0]).toContain('estimated disk about');
      expect(declined.events.slice(1)).toEqual(['ask', 'choose:decline']);

      const accepted = yield* gate(true, {interactive: true});
      expect(accepted.outcome).toMatchObject({kind: 'accepted', requested: true});
      expect(accepted.events.slice(1)).toEqual(['ask', 'choose:request']);
    }),
  );

  effectIt.effect('without a terminal skips and persists the decline without asking', () =>
    Effect.gen(function* () {
      const skipped = yield* gate(true, {interactive: false});
      expect(skipped.outcome.kind).toBe('declined');
      expect(skipped.events).not.toContain('ask');
      expect(skipped.events.at(-1)).toBe('choose:decline');
    }),
  );

  effectIt.effect('keeps current behavior for a small repository, explicit flags and requested vectors', () =>
    Effect.gen(function* () {
      for (const input of [
        {interactive: true, symbolCount: LARGE_REPOSITORY_SYMBOL_THRESHOLD - 1},
        {interactive: true, request: 'wait' as const},
        {interactive: true, request: 'off' as const},
        {interactive: true, request: 'background' as const},
        {interactive: true, semantic: {state: 'ready'}},
      ]) {
        const result = yield* gate(true, input);
        expect(result).toEqual({outcome: {kind: 'unchanged'}, events: []});
      }
    }),
  );

  effectIt.effect('reports a recorded decline at any size without asking again, except for --wait-vectors', () =>
    Effect.gen(function* () {
      const semantic = {state: 'not-requested', reason: 'vectors-declined'};
      for (const symbolCount of [10, LARGE]) {
        const result = yield* gate(true, {interactive: true, symbolCount, semantic});
        expect(result.outcome.kind).toBe('declined');
        expect(result.events).toEqual([]);
      }
      expect((yield* gate(true, {interactive: true, request: 'wait', semantic})).outcome.kind).toBe('unchanged');
    }),
  );
});
