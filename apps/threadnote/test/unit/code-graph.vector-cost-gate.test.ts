import {it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, Path} from 'effect';
import * as EffectString from 'effect/String';
import * as SqlClient from 'effect/sql/SqlClient';
import {TestClock} from 'effect/testing';
import {describe, expect, it} from 'vitest';
import {codeGraphLayout} from '@threadnote/graph/layout';
import {CodeGraphStore} from '@threadnote/graph/store';
import type {CodeGraphIndexSummary, CodeGraphSnapshot, RepositoryIdentity} from '@threadnote/graph/types';
import {
  CODE_GRAPH_VECTORS_DECLINED_BY_PERSON_REASON,
  CODE_GRAPH_VECTORS_DECLINED_REASON,
  readCodeGraphEmbeddingDemandLane,
} from '@threadnote/graph/vector/demand';
import {applyCodeGraphVectorChoice} from '@threadnote/graph/vector/worker';
import {SystemInfo} from '@threadnote/platform/system';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {codeGraphIndexVectorOutcome} from '@threadnote/threadnote/code_graph/commands/index_vectors';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {provideTestLayer} from '../helpers/effect-layer.js';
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
    readonly semantic?: {readonly state: string; readonly reason?: string; readonly declinedBy?: string};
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
      expect(declined.outcome).toMatchObject({kind: 'declined', declinedBy: 'person'});
      expect(declined.events).toHaveLength(3);
      expect(declined.events[0]).toContain('900,000 symbols');
      expect(declined.events[0]).toContain('estimated time about');
      expect(declined.events[0]).toContain('estimated disk about');
      expect(declined.events.slice(1)).toEqual(['ask', 'choose:decline-by-person']);

      const accepted = yield* gate(true, {interactive: true});
      expect(accepted.outcome).toMatchObject({kind: 'accepted', requested: true});
      expect(accepted.events.slice(1)).toEqual(['ask', 'choose:request']);
    }),
  );

  effectIt.effect('without a terminal skips and persists the decline without asking', () =>
    Effect.gen(function* () {
      const skipped = yield* gate(true, {interactive: false});
      expect(skipped.outcome.kind).toBe('declined');
      expect(skipped.outcome).not.toHaveProperty('declinedBy');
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

  effectIt.effect(
    'reports a recorded decline without asking when not interactive, flagged or below the threshold',
    () =>
      Effect.gen(function* () {
        const semantic = {state: 'not-requested', reason: 'vectors-declined'};
        for (const symbolCount of [10, LARGE]) {
          for (const input of [
            {interactive: false},
            {interactive: true, request: 'off' as const},
            {interactive: true, request: 'background' as const},
          ]) {
            const result = yield* gate(true, {...input, symbolCount, semantic});
            expect(result.outcome.kind).toBe('declined');
            expect(result.events).toEqual([]);
          }
        }
        expect((yield* gate(true, {interactive: true, request: 'wait', semantic})).outcome.kind).toBe('unchanged');
        const small = yield* gate(true, {interactive: true, symbolCount: 10, semantic});
        expect(small.outcome.kind).toBe('declined');
        expect(small.events).toEqual([]);
      }),
  );

  effectIt.effect('a recorded person refusal is reported without asking on a terminal', () =>
    Effect.gen(function* () {
      const semantic = {state: 'not-requested', reason: 'vectors-declined', declinedBy: 'person'};
      const result = yield* gate(true, {interactive: true, semantic});
      expect(result.outcome.kind).toBe('declined');
      expect(result.events).toEqual([]);
    }),
  );

  effectIt.effect('asks again on a terminal after an automatic decline, showing the cost; a refusal keeps it', () =>
    Effect.gen(function* () {
      const semantic = {state: 'not-requested', reason: 'vectors-declined'};
      const accepted = yield* gate(true, {interactive: true, semantic});
      expect(accepted.outcome).toMatchObject({kind: 'accepted', requested: true});
      expect(accepted.events[0]).toContain('900,000 symbols');
      expect(accepted.events.slice(1)).toEqual(['ask', 'choose:request']);
      const refused = yield* gate(false, {interactive: true, semantic});
      expect(refused.outcome).toMatchObject({kind: 'declined', declinedBy: 'person'});
      expect(refused.events.slice(1)).toEqual(['ask', 'choose:decline-by-person']);
    }),
  );
});

/** A ready graph whose symbol vectors a decline cancelled; returns the lane reader and the pieces tests need. */
const declinedGraph = () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const store = yield* CodeGraphStore;
    const baseSystem = yield* SystemInfo;
    const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-wait-vectors-decline-'});
    const identity: RepositoryIdentity = {
      caseMode: 'sensitive',
      checkoutId: EffectString.repeat(64)('d'),
      displayName: 'fixture',
      gitCommonDirectory: path.join(home, '.git'),
      headCommit: EffectString.repeat(40)('b'),
      objectFormat: 'sha1',
      repoRoot: home,
      repositoryId: EffectString.repeat(64)('a'),
      worktreeId: EffectString.repeat(64)('c'),
    };
    const snapshot: CodeGraphSnapshot = {
      id: 'cgsn_' + EffectString.repeat(40)('e'),
      repositoryId: identity.repositoryId,
      worktreeId: identity.worktreeId,
      commit: identity.headCommit,
      extractorSet: 'fixture',
      dirty: false,
      fileCount: 0,
      symbolCount: 0,
      edgeCount: 0,
      state: 'ready',
      completedAt: '2026-11-01T00:00:00.000Z',
    };
    const layout = codeGraphLayout(path, home, identity.checkoutId, identity.worktreeId);
    yield* store.activate(layout.databasePath, identity, snapshot, [], [], [], []);
    yield* store.promote(layout.databasePath, identity, snapshot.id);
    expect(yield* applyCodeGraphVectorChoice({threadnoteHome: home, layout, choice: 'decline'})).toBe(true);
    const config: RuntimeConfig = {
      account: 'local',
      agentContextHome: home,
      agentId: 'threadnote',
      manifestPath: path.join(home, 'manifest.yaml'),
      user: 'tester',
    };
    const indexed: CodeGraphIndexSummary = {
      diagnostics: [],
      durationMs: 1,
      identity,
      reusedFiles: 0,
      skippedFiles: 0,
      semantic: {state: 'ready', snapshotId: snapshot.id},
      snapshot,
    };
    const lane = store.withSession(
      layout.databasePath,
      Effect.gen(function* () {
        return yield* readCodeGraphEmbeddingDemandLane(yield* SqlClient.SqlClient, {
          worktreeId: identity.worktreeId,
        });
      }),
      {readOnly: true},
    );
    return {baseSystem, config, home, indexed, lane, layout};
  });

describe('--wait-vectors and a recorded decline', () => {
  effectIt.effect('an isolated builder child keeps the decline; a plain CLI run clears it', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const {baseSystem, config, indexed, lane} = yield* declinedGraph();
        const waitVectors = (environment: Record<string, string>) =>
          codeGraphIndexVectorOutcome(config, {
            indexed,
            vectorRequest: 'wait',
            vectorPolicy: 'wait',
            json: true,
            log: () => Effect.void,
          }).pipe(Effect.provideService(SystemInfo, SystemInfo.of({...baseSystem, environment: () => environment})));
        yield* waitVectors({THREADNOTE_CODE_GRAPH_ISOLATED_BUILDER: '1'});
        expect((yield* lane)?.reason).toBe(CODE_GRAPH_VECTORS_DECLINED_REASON);
        yield* waitVectors({});
        expect(yield* lane).toBeUndefined();
      }),
    ).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('an interactive refusal records the person reason, and a plain --wait-vectors run clears it', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const {baseSystem, config, home, indexed, lane, layout} = yield* declinedGraph();
        const outcome = yield* runSymbolVectorGate(
          decideSymbolVectorGate({
            request: 'default',
            symbolCount: LARGE,
            semantic: {state: 'not-requested', reason: CODE_GRAPH_VECTORS_DECLINED_REASON},
            interactive: true,
            dimensions: 768,
          }),
          {
            ask: () => Effect.succeed(false),
            choose: choice =>
              applyCodeGraphVectorChoice({threadnoteHome: home, layout, choice}).pipe(
                Effect.orElseSucceed(() => false),
              ),
            log: () => Effect.void,
          },
        );
        expect(outcome).toMatchObject({kind: 'declined', declinedBy: 'person'});
        expect((yield* lane)?.reason).toBe(CODE_GRAPH_VECTORS_DECLINED_BY_PERSON_REASON);
        const refused = yield* codeGraphIndexVectorOutcome(config, {
          indexed: {
            ...indexed,
            semantic: {state: 'not-requested', reason: CODE_GRAPH_VECTORS_DECLINED_REASON, declinedBy: 'person'},
          },
          vectorRequest: 'default',
          vectorPolicy: 'background',
          json: true,
          log: () => Effect.void,
        }).pipe(Effect.provideService(SystemInfo, SystemInfo.of({...baseSystem, environment: () => ({})})));
        expect(refused.summary.semantic).toMatchObject({
          reason: CODE_GRAPH_VECTORS_DECLINED_REASON,
          declinedBy: 'person',
        });
        yield* codeGraphIndexVectorOutcome(config, {
          indexed,
          vectorRequest: 'wait',
          vectorPolicy: 'wait',
          json: true,
          log: () => Effect.void,
        }).pipe(Effect.provideService(SystemInfo, SystemInfo.of({...baseSystem, environment: () => ({})})));
        expect(yield* lane).toBeUndefined();
      }),
    ).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('an interactive re-ask after a non-interactive decline requests vectors and clears the decline', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const {home, layout, lane} = yield* declinedGraph();
        const runGate = (answer: boolean, interactive: boolean) =>
          Effect.gen(function* () {
            const events: string[] = [];
            const outcome = yield* runSymbolVectorGate(
              decideSymbolVectorGate({
                request: 'default',
                symbolCount: LARGE,
                semantic: {state: 'not-requested', reason: CODE_GRAPH_VECTORS_DECLINED_REASON},
                interactive,
                dimensions: 768,
              }),
              {
                ask: () => Effect.sync(() => events.push('ask')).pipe(Effect.as(answer)),
                choose: choice =>
                  applyCodeGraphVectorChoice({threadnoteHome: home, layout, choice}).pipe(
                    Effect.orElseSucceed(() => false),
                  ),
                log: () => Effect.void,
              },
            );
            return {events, outcome};
          });
        const quiet = yield* runGate(true, false);
        expect(quiet.events).toEqual([]);
        expect((yield* lane)?.reason).toBe(CODE_GRAPH_VECTORS_DECLINED_REASON);
        const accepted = yield* runGate(true, true);
        expect(accepted.events).toEqual(['ask']);
        expect(accepted.outcome).toMatchObject({kind: 'accepted', requested: true});
        const requested = yield* lane;
        expect(requested?.reason).toBeUndefined();
        expect(requested?.state).not.toBe('cancelled');
      }),
    ).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );
});
