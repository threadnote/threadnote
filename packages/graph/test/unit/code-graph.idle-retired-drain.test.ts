import {describe, expect, it as effectIt} from '@effect/vitest';
import {Effect} from 'effect';
import type {BackgroundInferenceAdmissionShape} from '@threadnote/inference/background/admission';
import {
  makeCodeGraphIdleRetiredDrain,
  type CodeGraphRoutineMaintenanceTick,
} from '@threadnote/graph/maintenance/coordinator';
import type {CodeGraphRoutineMaintenanceResult} from '@threadnote/graph/store';
import {CODE_GRAPH_RETIRED_DRAIN_STATEMENT_ROWS} from '@threadnote/graph/store/view_cleanup';

const TICK: CodeGraphRoutineMaintenanceTick = {
  checkoutId: 'checkout',
  databasePath: '/graph.sqlite',
  threadnoteHome: '/home',
  writerLockPath: '/writer.lock',
};
const retiredPage = (remaining: boolean): CodeGraphRoutineMaintenanceResult => ({
  cleanup: 'retired-snapshot',
  expiredLeases: 0,
  remaining,
  retiredSnapshots: 0,
  rowsDeleted: 5_000,
  state: 'completed',
});

const harness = (grant: 'completed' | 'deferred', pages: ReadonlyArray<CodeGraphRoutineMaintenanceResult>) => {
  const statementRows: Array<number | undefined> = [];
  let admissions = 0;
  const admission: Pick<BackgroundInferenceAdmissionShape, 'runBatch'> = {
    runBatch: (_home, domain, program) => {
      admissions += 1;
      expect(domain).toBe('graph');
      return grant === 'completed'
        ? Effect.map(program, value => ({state: 'completed' as const, value}))
        : Effect.succeed({reason: 'cpu-busy' as const, state: 'deferred' as const});
    },
  };
  const drain = makeCodeGraphIdleRetiredDrain(admission, (_input, rows) =>
    Effect.sync(() => {
      statementRows.push(rows);
      return pages[Math.min(statementRows.length - 1, pages.length - 1)];
    }),
  );
  return {admissions: () => admissions, drain, statementRows};
};

describe('idle retired-snapshot drain', () => {
  effectIt.effect('uses whole-range statements only after a retired backlog and an idle grant', () =>
    Effect.gen(function* () {
      const {admissions, drain, statementRows} = harness('completed', [
        retiredPage(true),
        retiredPage(true),
        retiredPage(false),
      ]);
      yield* drain(TICK);
      yield* drain(TICK);
      yield* drain(TICK);
      yield* drain(TICK);
      // The first page finds the backlog; the next two drain it; the last runs an ordinary page again.
      expect(statementRows).toEqual([
        undefined,
        CODE_GRAPH_RETIRED_DRAIN_STATEMENT_ROWS,
        CODE_GRAPH_RETIRED_DRAIN_STATEMENT_ROWS,
        undefined,
      ]);
      expect(admissions()).toBe(2);
    }),
  );

  effectIt.effect('runs the ordinary page when the admission defers', () =>
    Effect.gen(function* () {
      const {admissions, drain, statementRows} = harness('deferred', [retiredPage(true)]);
      yield* drain(TICK);
      yield* drain(TICK);
      expect(statementRows).toEqual([undefined, undefined]);
      expect(admissions()).toBe(1);
    }),
  );
});
