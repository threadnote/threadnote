import {
  fillNativeNext,
  nativeNext,
  nativeNextForTaskAction,
  withNativeNext,
} from '@threadnote/workflow-automations/gates';
import {projectNativeTaskView} from '@threadnote/workflow-automations/task';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {Array as EffectArray, Effect, Option, Predicate} from 'effect';
import {busyTaskRefusal, startRetryNext} from './busy_refusal.js';
import {nativeMergedBaseUnproven, nativeMergedBaseUnreviewed} from './cycle_first_merged_delivery.js';
import {nativeBaseUnavailable} from './cycle_git.js';
import {nativeWorkflowError} from './memory.js';
import {readNativeWorkflowState} from './store.js';
import {sourceChangedCodes, watchRecovery} from './task_pr_watch.js';

/**
 * A runId that names no run cannot be read or continued, so the next step is a start. Only a compact start knows the
 * intent; other actions name what the caller must supply.
 */
const unknownRunNext = (input: Readonly<Record<string, unknown>>) =>
  startRetryNext({
    callerCwd: input.callerCwd,
    installationTarget: '<installationTarget>',
    ...(input.command === 'compact-start' ? {intent: input.intent} : {featureName: '<featureName>'}),
  });

/**
 * A refusal without a named next command points at the action on the current task card, or at reopen when a deliver
 * card's source changed, and at a new base when the base of the phase is gone. A refused reconcile points at the task view, because the plan it waits for is not in stored
 * state. Placeholders the card or the request already answer are filled; a refused reference is never one of them, so
 * the card's current reference takes its place.
 */
export const withTaskNext = (config: RuntimeConfig, input: unknown, cause: unknown) =>
  Effect.gen(function* () {
    const refusal = nativeWorkflowError(cause);
    if (refusal.code === 'run-not-found' && Predicate.isObject(input)) {
      const start = unknownRunNext(input);
      return yield* start ? withNativeNext(refusal, start) : refusal;
    }
    const error = busyTaskRefusal(input, watchRecovery(input, refusal));
    if (!Predicate.isObject(input) || typeof input.runId !== 'string' || typeof input.callerCwd !== 'string')
      return yield* error;
    const {runId, callerCwd} = input;
    // Project the card from stored state only: a refusal must not reach providers or watches.
    const current = yield* readNativeWorkflowState(config, runId).pipe(Effect.exit);
    const stored = current._tag === 'Success' ? current.value : undefined;
    const view = stored ? projectNativeTaskView(stored.state, stored.revision) : undefined;
    const reopenPhase =
      view?.next.action === 'deliver' &&
      (sourceChangedCodes.has(error.code) || error.code === nativeMergedBaseUnreviewed)
        ? view.next.phaseId
        : undefined;
    const phaseId = view && 'phaseId' in view.next ? view.next.phaseId : undefined;
    const missingBase =
      error.code === nativeBaseUnavailable
        ? Option.getOrUndefined(
            EffectArray.findFirst(stored?.state.cycle?.state.plan.phases ?? [], phase => phase.id === phaseId),
          )
        : undefined;
    const next =
      error.next ??
      (!view || input.command === 'reconcile' || error.code === nativeMergedBaseUnproven
        ? nativeNext.view({runId, callerCwd})
        : missingBase
          ? nativeNext.moveBase({runId, callerCwd}, missingBase, '<baseBranch>', 'Git cannot find the old base.')
          : reopenPhase
            ? nativeNext.reopen({runId, callerCwd}, reopenPhase)
            : nativeNextForTaskAction(view.next.action, runId, callerCwd, stored?.state.cycle?.state.plan.delivery));
    return yield* withNativeNext(
      error,
      fillNativeNext(next, {
        taskRef: view?.taskRef,
        snapshotRef: view?.phase?.snapshot?.snapshotRef,
        validationRef:
          typeof input.validationRef === 'string' && !/-ref$/u.test(error.code)
            ? input.validationRef
            : view?.phase?.validationRef,
      }),
    );
  });
