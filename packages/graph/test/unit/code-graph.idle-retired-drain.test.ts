import {describe, expect, it as effectIt} from '@effect/vitest';
import {Effect, Fiber} from 'effect';
import {TestClock} from 'effect/testing';
import {
  type BackgroundBatchAuthority,
  type BackgroundInferenceAdmissionShape,
  CurrentBackgroundBatchAuthority,
} from '@threadnote/inference/background/admission';
import {
  makeCodeGraphIdleRetiredDrain,
  type CodeGraphRoutineMaintenanceTick,
} from '@threadnote/graph/maintenance/coordinator';
import type {CodeGraphRoutineMaintenanceResult} from '@threadnote/graph/store';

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
const AUTHORITY: BackgroundBatchAuthority = {
  domain: 'graph',
  home: '/home',
  owner: {identityKind: 'runtime', processId: 1, token: '00000000-0000-0000-0000-000000000000'},
};

const harness = (
  grant: 'completed' | 'deferred' | 'floor',
  pages: ReadonlyArray<CodeGraphRoutineMaintenanceResult>,
  pageMilliseconds = 100,
) => {
  let pageCalls = 0;
  let admissions = 0;
  const admission: Pick<BackgroundInferenceAdmissionShape, 'runBatch'> = {
    runBatch: (_home, domain, program) => {
      admissions += 1;
      expect(domain).toBe('graph');
      if (grant === 'deferred') return Effect.succeed({reason: 'cpu-busy' as const, state: 'deferred' as const});
      return program.pipe(
        Effect.map(value => ({state: 'completed' as const, value})),
        Effect.provideService(CurrentBackgroundBatchAuthority, {
          ...AUTHORITY,
          ...(grant === 'floor' ? {progressFloor: true as const} : {}),
        }),
      );
    },
  };
  const drainTick = makeCodeGraphIdleRetiredDrain(admission, () =>
    Effect.sleep(pageMilliseconds).pipe(Effect.as(pages[Math.min(pageCalls++, pages.length - 1)])),
  );
  // Pages and the pause between them use the test clock; move it past any turn in one step.
  const drain = (tick: CodeGraphRoutineMaintenanceTick) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.forkChild(drainTick(tick));
      yield* TestClock.adjust(60_000);
      return yield* Fiber.join(fiber);
    });
  return {admissions: () => admissions, drain, pageCalls: () => pageCalls};
};

describe('idle retired-snapshot drain', () => {
  effectIt.effect('drains several pages in one admitted turn only after a retired backlog', () =>
    Effect.gen(function* () {
      const {admissions, drain, pageCalls} = harness('completed', [
        retiredPage(true),
        retiredPage(true),
        retiredPage(true),
        retiredPage(false),
      ]);
      expect(yield* drain(TICK)).toMatchObject({rowsDeleted: 5_000});
      expect(admissions()).toBe(0);
      // The admitted turn continues until the backlog ends.
      expect(yield* drain(TICK)).toMatchObject({remaining: false, rowsDeleted: 15_000});
      expect(pageCalls()).toBe(4);
      yield* drain(TICK);
      expect(admissions()).toBe(1);
    }),
  );

  effectIt.effect('stops an admitted turn before a page could pass the batch deadline', () =>
    Effect.gen(function* () {
      const {drain, pageCalls} = harness('completed', [retiredPage(true)], 3_000);
      yield* drain(TICK);
      // Pages end at 3.0, 6.05 and 9.1 s; the turn starts no page after 8 s.
      expect(yield* drain(TICK)).toMatchObject({remaining: true, rowsDeleted: 15_000});
      expect(pageCalls()).toBe(4);
    }),
  );

  effectIt.effect('runs one ordinary page when the admission defers or grants a progress-floor turn', () =>
    Effect.gen(function* () {
      for (const grant of ['deferred', 'floor'] as const) {
        const {admissions, drain, pageCalls} = harness(grant, [retiredPage(true)]);
        yield* drain(TICK);
        yield* drain(TICK);
        expect(pageCalls()).toBe(2);
        expect(admissions()).toBe(1);
      }
    }),
  );
});
