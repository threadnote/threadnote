import {it as effectIt} from '@effect/vitest';
import {WorkflowAutomationError} from '@threadnote/workflow-automations/contracts';
import {Clock, type Duration, Effect, Fiber} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {
  awaitPendingFinish,
  finishWaitMilliseconds,
  type FinishContinuation,
  makeContentionResume,
} from '../../src/workflow_automation/task_finish_wait.js';

const refusal = (code: string) => WorkflowAutomationError.make({code, message: code});
type Finish = {readonly status: string; readonly prepareRef?: string; readonly finishRef?: string};
const prepare: Finish = {status: 'pending', prepareRef: 'prepare'};

/** Run the wait over scripted steps; the last step repeats. */
const wait = (steps: ReadonlyArray<Effect.Effect<Finish, WorkflowAutomationError>>, elapsed: Duration.Input) =>
  Effect.gen(function* () {
    const contention = makeContentionResume();
    const continuations: FinishContinuation[] = [];
    const fiber = yield* awaitPendingFinish(prepare, yield* Clock.currentTimeMillis, contention, continuation =>
      Effect.suspend(() => {
        continuations.push(continuation);
        return steps[Math.min(continuations.length, steps.length) - 1];
      }),
    ).pipe(Effect.result, Effect.forkChild);
    yield* TestClock.adjust(elapsed);
    return {result: yield* Fiber.join(fiber), continuations};
  });

describe('native task finish wait', () => {
  effectIt.effect('continues by reference through a busy step until the closeout is complete', () =>
    Effect.gen(function* () {
      const finishing: Finish = {status: 'pending', finishRef: 'finish'};
      const complete: Finish = {status: 'complete', finishRef: 'finish'};
      const waited = yield* wait(
        [Effect.fail(refusal('job-busy')), Effect.succeed(finishing), Effect.succeed(complete)],
        '2 seconds',
      );
      expect(waited.result).toMatchObject({_tag: 'Success', success: complete});
      expect(waited.continuations).toEqual([{prepareRef: 'prepare'}, {prepareRef: 'prepare'}, {finishRef: 'finish'}]);
    }),
  );

  effectIt.effect('returns the last pending result at the deadline', () =>
    Effect.gen(function* () {
      const waited = yield* wait([Effect.succeed(prepare)], finishWaitMilliseconds);
      expect(waited.result).toMatchObject({_tag: 'Success', success: prepare});
    }),
  );

  effectIt.effect('stops at once for a refusal that waiting cannot clear', () =>
    Effect.gen(function* () {
      const waited = yield* wait([Effect.fail(refusal('closeout-source-drift'))], '1 second');
      expect(waited.result).toMatchObject({_tag: 'Failure', failure: {code: 'closeout-source-drift'}});
      expect(waited.continuations).toHaveLength(1);
    }),
  );

  effectIt('resumes a contention-blocked job once for each call', () => {
    const contention = makeContentionResume();
    const blocked = {status: 'blocked-with-progress', code: 'memory-busy'};
    expect(contention.admits({status: 'blocked-with-progress', code: 'job-source-drift'})).toBe(false);
    expect([contention.admits(blocked), contention.exhausted()]).toEqual([true, false]);
    expect([contention.admits(blocked), contention.exhausted()]).toEqual([false, true]);
  });
});
