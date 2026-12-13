import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect, it} from 'vitest';
import {
  BUILD_SYMBOL_VECTORS_COMMAND,
  decideSymbolVectorGate,
  estimateSymbolVectorCost,
  LARGE_REPOSITORY_SYMBOL_THRESHOLD,
  runSymbolVectorGate,
  type SymbolVectorRequest,
} from '@threadnote/threadnote/code_graph/commands/vector_cost';

const LARGE = 900_000;

/** Records the order of log lines, questions and persisted choices; `answer` is the injected reply. */
function recorder(answer: boolean) {
  const events: string[] = [];
  return {
    events,
    dependencies: {
      ask: (question: string) => Effect.sync(() => events.push(`ask:${question}`)).pipe(Effect.as(answer)),
      choose: (choice: 'decline' | 'request') =>
        Effect.sync(() => events.push(`choose:${choice}`)).pipe(Effect.as(true)),
      log: (line: string) => Effect.sync(() => void events.push(`log:${line}`)),
    },
  };
}

const gate = (
  answer: boolean,
  input: {readonly request?: SymbolVectorRequest; readonly symbolCount?: number; readonly interactive: boolean},
) => {
  const recorded = recorder(answer);
  return runSymbolVectorGate(
    decideSymbolVectorGate({
      request: input.request ?? 'default',
      symbolCount: input.symbolCount ?? LARGE,
      semantic: {state: 'not-requested'},
      interactive: input.interactive,
      dimensions: 768,
    }),
    recorded.dependencies,
  ).pipe(Effect.map(outcome => ({outcome, events: recorded.events})));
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
      expect(declined.outcome).toMatchObject({kind: 'declined', asked: true, persisted: true});
      const [cost, question, choice, skipped] = declined.events;
      expect(cost).toContain('900,000 symbols');
      expect(cost).toContain('estimated time about');
      expect(cost).toContain('estimated disk about');
      expect(question).toMatch(/^ask:/u);
      expect(choice).toBe('choose:decline');
      expect(skipped).toContain(BUILD_SYMBOL_VECTORS_COMMAND);
      expect(declined.events).toHaveLength(4);

      const accepted = yield* gate(true, {interactive: true});
      expect(accepted.outcome).toMatchObject({kind: 'accepted', requested: true});
      expect(EffectArray.map(accepted.events.slice(0, 3), event => EffectString.split(':')(event)[0])).toEqual([
        'log',
        'ask',
        'choose',
      ]);
      expect(accepted.events[2]).toBe('choose:request');
      expect(accepted.events).not.toContain('choose:decline');
    }),
  );

  effectIt.effect('without a terminal skips, persists the decline and prints the build command', () =>
    Effect.gen(function* () {
      const skipped = yield* gate(true, {interactive: false});
      expect(skipped.outcome).toMatchObject({kind: 'declined', asked: false, persisted: true});
      expect(EffectArray.some(skipped.events, EffectString.startsWith('ask:'))).toBe(false);
      expect(skipped.events).not.toContain('choose:request');
      expect(skipped.events).toContain('choose:decline');
      expect(skipped.events.at(-1)).toContain(BUILD_SYMBOL_VECTORS_COMMAND);
    }),
  );

  effectIt.effect('keeps current behavior for a small repository and for explicit flags', () =>
    Effect.gen(function* () {
      for (const input of [
        {interactive: true, symbolCount: LARGE_REPOSITORY_SYMBOL_THRESHOLD - 1},
        {interactive: true, request: 'wait' as const},
        {interactive: true, request: 'off' as const},
        {interactive: false, request: 'wait' as const},
      ]) {
        const result = yield* gate(true, input);
        expect(result.events).toEqual([]);
      }
    }),
  );

  effectIt.effect('does not ask again after a recorded decline or when vectors are already requested', () =>
    Effect.gen(function* () {
      const recorded = recorder(true);
      const previous = yield* runSymbolVectorGate(
        decideSymbolVectorGate({
          request: 'default',
          symbolCount: LARGE,
          semantic: {state: 'not-requested', reason: 'vectors-declined'},
          interactive: true,
        }),
        recorded.dependencies,
      );
      expect(previous.kind).toBe('previously-declined');
      expect(recorded.events).toHaveLength(1);
      expect(recorded.events[0]).toContain(BUILD_SYMBOL_VECTORS_COMMAND);
      expect(
        decideSymbolVectorGate({request: 'default', symbolCount: LARGE, semantic: {state: 'ready'}, interactive: true}),
      ).toEqual({kind: 'already-requested'});
    }),
  );
});
