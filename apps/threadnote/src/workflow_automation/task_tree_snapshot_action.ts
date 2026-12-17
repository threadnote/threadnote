import {Array as EffectArray, Effect, Option, Predicate} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {runCommandEffect} from '@threadnote/platform/command';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {
  nativeNext,
  nativeNextCommand,
  nativeNextForTaskAction,
  nativeRefusal,
} from '@threadnote/workflow-automations/gates';
import {sha256HexSync} from '../workflow_memory/native_digest.js';
import {gitValue} from '../utils.js';
import {readNativeWorkflowState} from './store.js';
import {readNativeTaskView} from './task.js';
import {runWorkflowAutomation} from './index.js';
import type {NativeTaskActionRequest} from './task_actions.js';
import {
  cycleRequest,
  fail,
  inCheckout,
  nativeTaskSnapshotSummary,
  taskActionSnapshotRef,
  type NativeTaskCycleRuntime,
  type NativeTaskStoredState,
} from './task_action_helpers.js';

const outOfPlanPreviewLimit = 20;
const recordableActions = new Set(['implement', 'review', 'validate']);
// A new tree replaces the blocked review target. The per-phase review budget still counts every accepted review.
const reviewRecoveryActions = new Set(['resolve-review-failure', 'expand-review-budget']);

const cleanHeadTree = (checkout: string) =>
  Effect.gen(function* () {
    const git = (args: readonly string[]) =>
      runCommandEffect('git', ['--no-optional-locks', '-C', checkout, ...args], {
        timeoutMs: 30_000,
        maxOutputBytes: 4096,
      });
    const status = yield* git(['status', '--porcelain', '--untracked-files=all']);
    if (status.exitCode !== 0 || EffectString.trim(status.stdout)) return undefined;
    const tree = yield* git(['rev-parse', '--verify', 'HEAD^{tree}']);
    return tree.exitCode === 0 ? EffectString.trim(tree.stdout) : undefined;
  }).pipe(Effect.orElseSucceed(() => undefined));

/** Undelivered phases that share the moved branch or stack on it move with it, so the plan keeps its shape. */
export const reboundPhases = (
  cycle: {
    readonly plan: {
      readonly phases: readonly {readonly id: string; readonly branch: string; readonly baseBranch: string}[];
    };
    readonly phases: Readonly<Record<string, {readonly delivery?: unknown}>>;
  },
  phaseId: string,
  branch: string,
) => {
  const moved = Option.getOrUndefined(EffectArray.findFirst(cycle.plan.phases, phase => phase.id === phaseId));
  const move = (name: string) => (name === moved?.branch ? branch : name);
  return EffectRecord.fromEntries(
    EffectArray.map(cycle.plan.phases, phase => [
      phase.id,
      cycle.phases[phase.id]?.delivery
        ? {branch: phase.branch, baseBranch: phase.baseBranch}
        : {
            branch: move(phase.branch),
            // Work that started on its own base branch leaves that base where it is.
            baseBranch: moved?.baseBranch === moved?.branch ? phase.baseBranch : move(phase.baseBranch),
          },
    ]),
  );
};

/**
 * Refuses a snapshot on another branch than the bound one. A compact plan can bind its phase to the checked-out
 * branch, because its confirmation holds the bindings: next does that, and the working tree stays as it is.
 */
const refuseCompactBranchDrift = (
  scope: {readonly runId: string; readonly callerCwd: string},
  cycle: NativeTaskCycleRuntime['state'],
  phaseId: string,
  authoring: unknown,
) =>
  Effect.gen(function* () {
    const bound = Option.getOrUndefined(
      EffectArray.findFirst(cycle.plan.phases, phase => phase.id === phaseId),
    )?.branch;
    const branch = yield* gitValue(['branch', '--show-current'], scope.callerCwd);
    if (
      !branch ||
      branch === bound ||
      !Predicate.isObject(authoring) ||
      typeof authoring.intentHash !== 'string' ||
      !Predicate.isObject(authoring.confirmation) ||
      authoring.confirmation.bindings === undefined
    )
      return;
    // A branch that the plan already uses as a branch or base cannot take this phase without changing the phase order.
    if (EffectArray.some(cycle.plan.phases, phase => phase.branch === branch || phase.baseBranch === branch))
      return yield* nativeRefusal(
        'branch-drift',
        `Phase ${phaseId} is bound to branch ${bound}, but this checkout is on ${branch}, which the plan already uses. To keep your changes, run git switch -c <new branch>, then call next. Otherwise run git switch ${bound}.`,
        {next: nativeNext.snapshot(scope)},
      );
    const bindings = reboundPhases(cycle, phaseId, branch);
    const reconcileReason = `The work of phase ${phaseId} is on branch ${branch}.`;
    return yield* nativeRefusal(
      'branch-drift',
      `Phase ${phaseId} is bound to branch ${bound}, but this checkout is on ${branch}. To keep the work on ${branch}, call next, then record the snapshot again; your changes stay as they are. Otherwise run git switch ${bound}.`,
      {
        next: nativeNextCommand(
          'workflow_task_compact_confirm',
          'compact-confirm',
          {
            command: 'task-action compact-confirm',
            flags: {
              ...scope,
              intentHash: authoring.intentHash,
              reconcileReason,
              bindings: JSON.stringify(bindings),
            },
          },
          {...scope, presentedIntentHash: authoring.intentHash, reconcileReason, bindings},
        ),
      },
    );
  });

/** Standard profile: record the current tree for the phase on the task card, with no packet precondition. */
export const recordNativeTaskTreeSnapshot = (
  config: RuntimeConfig,
  request: Extract<NativeTaskActionRequest, {command: 'record-snapshot'}>,
  stored: NativeTaskStoredState,
  checkout: string,
  runtime: NativeTaskCycleRuntime,
) =>
  Effect.gen(function* () {
    const view = yield* readNativeTaskView(config, {runId: request.runId, callerCwd: checkout, role: 'implementation'});
    const phaseId = view.next.phaseId;
    const scope = {runId: request.runId, callerCwd: checkout};
    if (view.next.action === 'deliver' && phaseId) {
      // Committing a tree that was validated dirty changes HEAD only, so the validated snapshot still applies.
      const validatedTree = runtime.state.phases[phaseId]?.tree;
      if (validatedTree && (yield* cleanHeadTree(checkout)) === validatedTree)
        return {
          status: 'unchanged',
          replayed: true,
          phaseId,
          tree: validatedTree,
          note: `Phase ${phaseId} is validated for this exact tree. Deliver it; no new snapshot is needed.`,
          next: nativeNext.deliver(scope, view.delivery),
        };
      return yield* nativeRefusal(
        'task-not-ready',
        `Phase ${phaseId} is validated and waits for delivery; reopen it to record a changed tree.`,
        {next: nativeNext.reopen(scope, phaseId)},
      );
    }
    const recordable =
      reviewRecoveryActions.has(view.next.action) ||
      (view.status === 'ready' && recordableActions.has(view.next.action));
    if (!phaseId || !recordable)
      return yield* nativeRefusal(
        'task-not-ready',
        `The current task card asks for ${view.next.action}, not a new source snapshot.`,
        {next: nativeNextForTaskAction(view.next.action, request.runId, checkout, view.delivery)},
      );
    yield* refuseCompactBranchDrift(scope, runtime.state, phaseId, 'authoring' in view ? view.authoring : undefined);
    const before = EffectArray.filter(runtime.snapshots, entry => entry.snapshot.phaseId === phaseId).at(-1);
    yield* inCheckout(
      runWorkflowAutomation(
        config,
        cycleRequest(stored, {
          command: 'snapshot',
          phaseId,
          treeBound: true,
          ...(request.reason === undefined ? {} : {reason: request.reason}),
          expectedRevision: stored.revision,
        }),
      ),
      checkout,
    );
    const latest = (yield* readNativeWorkflowState(config, request.runId))?.state.cycle;
    const recorded = EffectArray.filter(latest?.snapshots ?? [], entry => entry.snapshot.phaseId === phaseId).at(-1);
    const baseline = latest?.baselines[phaseId];
    if (!recorded || !baseline)
      return yield* fail('snapshot-not-recorded', 'The canonical snapshot was not persisted.');
    const outOfPlan = recorded.snapshot.outOfPlan ?? [];
    const more = outOfPlan.length - outOfPlanPreviewLimit;
    // The canonical snapshot keeps every path; the response names the first paths and counts the rest.
    const detail = {files: outOfPlan.slice(0, outOfPlanPreviewLimit), ...(more > 0 ? {more} : {})};
    // A diverged local base keeps its own commit, so the snapshot can include upstream-only changes.
    const comparison = recorded.snapshot.comparisonEvidence;
    return {
      status: 'recorded',
      replayed: recorded.snapshot.snapshotId === before?.snapshot.snapshotId,
      ...(outOfPlan.length > 0
        ? {warnings: [{_tag: 'warn' as const, gate: 'scope.out-of-plan' as const, detail}]}
        : {}),
      ...(comparison?.divergedUpstream
        ? {
            note: `The local branch ${comparison.baseBranch} has diverged from ${comparison.divergedUpstream}. The snapshot compares against the local branch.`,
          }
        : {}),
      snapshot: nativeTaskSnapshotSummary(recorded),
      snapshotRef: taskActionSnapshotRef(
        {
          version: 1,
          kind: 'work',
          runId: request.runId,
          generationHash: sha256HexSync(stored.state.generation),
          phaseId,
          phaseHash: recorded.snapshot.phaseHash,
          baselineHead: baseline.head,
          baselineTree: baseline.tree,
          baselineRef: baseline.pinnedRef,
        },
        recorded,
      ),
    };
  });
