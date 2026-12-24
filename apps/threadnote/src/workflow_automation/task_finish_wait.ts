/** A finish waits for its own background jobs, so that one call usually completes the closeout. */
import {Clock, Effect} from 'effect';
import {busyRefusalCodes, contentionBlockedJob} from './busy_refusal.js';
import {nativeWorkflowError} from './memory.js';

export const finishPollMilliseconds = 500;
export const finishWaitMilliseconds = 20_000;

/**
 * The automatic resumes of one finish call. Contention that persists must not spin, so a call resumes a blocked job
 * once; after that the job waits for the next call.
 */
export const makeContentionResume = () => {
  let used = false;
  let exhausted = false;
  return {
    /** Whether this step may resume a job that only contention blocked. */
    admits: (job: unknown) => {
      if (!contentionBlockedJob(job)) return false;
      exhausted = used;
      used = true;
      return !exhausted;
    },
    exhausted: () => exhausted,
  };
};
export type ContentionResume = ReturnType<typeof makeContentionResume>;

type PendingFinish = {readonly status: string; readonly prepareRef?: string; readonly finishRef?: string};
export type FinishContinuation = {readonly finishRef: string} | {readonly prepareRef: string};

/**
 * Continue a pending finish by its own reference until it is not pending or the wait ends. A busy refusal of a
 * continued step keeps the last pending result; every other refusal ends the wait.
 */
export const awaitPendingFinish = <A extends PendingFinish, E, R>(
  first: A,
  startedAt: number,
  contention: ContentionResume,
  step: (continuation: FinishContinuation) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    let result = first;
    while (result.status === 'pending' && !contention.exhausted()) {
      const continuation: FinishContinuation | undefined =
        result.finishRef !== undefined
          ? {finishRef: result.finishRef}
          : result.prepareRef !== undefined
            ? {prepareRef: result.prepareRef}
            : undefined;
      if (
        !continuation ||
        (yield* Clock.currentTimeMillis) - startedAt + finishPollMilliseconds > finishWaitMilliseconds
      )
        break;
      yield* Effect.sleep(finishPollMilliseconds);
      const pending = result;
      result = yield* step(continuation).pipe(
        Effect.catchIf(
          cause => busyRefusalCodes.has(nativeWorkflowError(cause).code),
          () => Effect.succeed(pending),
        ),
      );
    }
    return result;
  });
