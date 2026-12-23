import {Array as EffectArray, Effect, Schema, String as EffectString} from 'effect';
import {Command} from 'effect/cli';
import * as EffectRecord from 'effect/Record';
import {it as effectIt} from '@effect/vitest';
import {describe, expect} from 'vitest';
import {runCommandEffect} from '@threadnote/platform/command';
import {NativeAuthoringPlanDocumentSchema, nativeAuthoringDigest} from '@threadnote/workflow-automations/authoring';
import {nativeCyclePhaseReviewUsage} from '@threadnote/workflow-automations/cycle-runtime';
import {decodeNativeTaskActionRef, encodeNativeTaskActionRef} from '@threadnote/workflow-automations/task';
import {readNativeTaskView} from '../../src/workflow_automation/task.js';
import {runNativeTaskAction} from '../../src/workflow_automation/task_actions.js';
import {makeNativeTaskActionCommands} from '../../src/effect/workflow_cli.js';
import {readNativeWorkflowState} from '../../src/workflow_automation/store.js';
import {sha256HexSync} from '../../src/workflow_memory/native_digest.js';
import {stableJson} from '../../src/workflow_memory/protocol.js';
import {nativeFixture} from './native-automation-fixture.js';
import {fixture, object, run} from './native-cycle-lifecycle-fixture.js';

/** Phases `one` and `two`; the admission makes `one` the next phase and pins its baseline. */
const replannable = Effect.fn('test.nativeTask.replannable')(function* (stacked = false) {
  const f = yield* fixture(['one', 'two'], 'local', false, true, stacked);
  const onMain = (ids: readonly string[]) =>
    EffectRecord.fromEntries(EffectArray.map(ids, id => [id, {branch: 'feature/' + id, baseBranch: 'main'}] as const));
  /** Approves a plan with only these phases. Each call of the result repeats the reconcile that the run waits for. */
  const replan = (...ids: readonly string[]) =>
    Effect.gen(function* () {
      yield* f.revise({
        phases: EffectArray.filter(f.document.phases, phase => ids.includes(phase.id)),
        decisions: EffectArray.map(f.document.decisions, decision => ({...decision, affectedPhases: ids})),
      });
      const {taskRef} = yield* readNativeTaskView(f.config, {runId: 'native-run', callerCwd: f.repo});
      return (bindings = onMain(ids)) =>
        runNativeTaskAction(f.config, {
          command: 'reconcile',
          runId: 'native-run',
          callerCwd: f.repo,
          taskRef: String(taskRef),
          reason: 'The approved plan has other phases.',
          bindings,
        });
    });
  const cycle = () =>
    readNativeWorkflowState(f.config, 'native-run').pipe(
      Effect.map(value => {
        if (!value?.state.cycle) throw new Error('Expected a canonical cycle.');
        return value.state.cycle;
      }),
    );
  return {...f, cycle, replan};
});

describe('standard task plan reconciliation', () => {
  effectIt.effect('binds a ready standard root and preserves PR delivery, base transitions and exact replay', () =>
    Effect.gen(function* () {
      const f = yield* fixture(['one'], 'pr');
      yield* f.git(['remote', 'add', 'origin', 'https://github.com/example/repo.git']);
      yield* f.git(['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
      const head = EffectString.trim((yield* f.git(['rev-parse', 'main'])).stdout);
      yield* f.git(['update-ref', 'refs/remotes/origin/main', head]);
      yield* f.mutate('begin-phase', {phaseId: 'one'});
      const initial = yield* readNativeWorkflowState(f.config, 'native-run');
      if (!initial?.state.cycle) throw new Error('Expected initial cycle.');
      const prior = initial.state.cycle;
      const document = {
        ...f.document,
        objective: 'Deliver each phase with the reviewed persistence contract.',
        review: {required: true, reason: 'Independently review the revised contract.'},
      };
      const sourceRoot = object(object(f.exported.source).root);
      const save = (ready: boolean, revision: unknown, review?: unknown) =>
        f
          .call({
            ...f.base('authoring'),
            command: 'save',
            document,
            ready,
            uri: sourceRoot.uri,
            expectedRevision: revision,
            ...(review ? {review} : {}),
          })
          .pipe(Effect.map(value => object(object(value).authoring)));
      // A standard plan has no compact confirmation, but required exact review
      // and ready promotion still gate its reconciliation authority.
      const draft = yield* save(true, sourceRoot.revision);
      expect(draft.readiness).toBe('draft');
      const unready = yield* readNativeTaskView(f.config, {runId: 'native-run', callerCwd: f.repo});
      expect(unready.next.action).toBe('workflow_task_author');
      const unreadyBytes = yield* f.fs.readFileString(f.statePath());
      const refusedDraft = yield* runNativeTaskAction(f.config, {
        command: 'reconcile',
        runId: 'native-run',
        callerCwd: f.repo,
        taskRef: String(unready.taskRef),
        reason: 'An unreviewed plan has no readiness authority.',
      }).pipe(Effect.result);
      expect(refusedDraft).toMatchObject({failure: {code: 'stale-task-ref'}});
      expect(yield* f.fs.readFileString(f.statePath())).toBe(unreadyBytes);
      const ready = yield* save(true, object(draft.root).revision, {
        documentHash: nativeAuthoringDigest(document),
        outcome: 'accepted',
        blockingIssueCount: 0,
      });
      const priorRootView = yield* readNativeTaskView(f.config, {runId: 'native-run', callerCwd: f.repo});
      const savedState = yield* readNativeWorkflowState(f.config, 'native-run');
      const rootReceipt = savedState?.state.operations.at(-1);
      if (!rootReceipt?.artifact) throw new Error('Expected verified ready root receipt.');
      const custom = object(
        yield* f.call({
          ...f.base('write'),
          operationId: 'custom-standard-root',
          artifactKey: 'author-root-plan',
          role: 'authoring-root',
          nameHint: 'reviewed-standard-plan',
          body: rootReceipt.artifact.body,
          expectedRevision: null,
          storageKind: 'durable',
        }),
      );
      const customArtifact = object(custom.artifact);
      const saved: Record<string, unknown> = {
        ...ready,
        root: {uri: customArtifact.uri, memoryId: customArtifact.memoryId, revision: customArtifact.revision},
      };
      expect(object(saved.root).uri).not.toBe(sourceRoot.uri);
      expect(object(saved.root).uri).toContain('reviewed-standard-plan');
      expect(saved).toMatchObject({readiness: 'ready'});
      expect(saved.confirmation).toBeUndefined();
      expect(saved.documentHash).not.toBe(saved.intentHash);
      const view = yield* readNativeTaskView(f.config, {runId: 'native-run', callerCwd: f.repo});
      expect(view).toMatchObject({next: {action: 'reconcile-plan'}, authoring: {status: 'awaiting-admission'}});
      const taskRef = String(view.taskRef);
      const ref = decodeNativeTaskActionRef(taskRef);
      if (!ref) throw new Error('Expected a typed reconciliation reference.');
      expect(ref.payloadDigest).toBe(
        sha256HexSync(
          stableJson({
            uri: object(saved.root).uri,
            revision: object(saved.root).revision,
            documentHash: saved.documentHash,
            intentHash: saved.intentHash,
          }),
        ),
      );
      const bindings = {one: {branch: 'feature/one', baseBranch: 'refs/remotes/origin/main'}};
      const reconcile = (reference = taskRef, selectedBindings = bindings) =>
        runNativeTaskAction(f.config, {
          command: 'reconcile',
          runId: 'native-run',
          callerCwd: f.repo,
          taskRef: reference,
          reason: 'Use the reviewed standard plan and its physical upstream base.',
          bindings: selectedBindings,
        });
      const before = yield* f.fs.readFileString(f.statePath());
      expect(yield* reconcile(String(priorRootView.taskRef)).pipe(Effect.result)).toMatchObject({
        failure: {code: 'stale-task-ref'},
      });
      expect(yield* f.fs.readFileString(f.statePath())).toBe(before);
      const {payloadDigest: _digest, ...missingDigest} = ref;
      for (const altered of [
        missingDigest,
        {...ref, payloadDigest: EffectString.repeat(64)('0')},
        {...ref, stateRevision: EffectString.repeat(64)('0')},
        {...ref, generationHash: EffectString.repeat(64)('0')},
        {...ref, phaseId: 'one'},
      ]) {
        expect(yield* reconcile(encodeNativeTaskActionRef(altered)).pipe(Effect.result)).toMatchObject({
          failure: {code: 'stale-task-ref'},
        });
        expect(yield* f.fs.readFileString(f.statePath())).toBe(before);
      }
      expect(
        yield* reconcile(taskRef, {one: {branch: 'feature/other', baseBranch: 'main'}}).pipe(Effect.result),
      ).toMatchObject({failure: {code: 'invalid-request'}});
      expect(yield* f.fs.readFileString(f.statePath())).toBe(before);
      expect(yield* reconcile()).toMatchObject({status: 'reconciled', replayed: false, delivery: 'pr'});
      const after = yield* readNativeWorkflowState(f.config, 'native-run');
      const runtime = after?.state.cycle;
      if (!runtime) throw new Error('Expected reconciled cycle.');
      expect(runtime.state.plan.delivery).toBe('pr');
      expect(runtime.state.plan.source.root).toEqual(saved.root);
      expect(runtime.state.plan.phases[0]).toMatchObject(bindings.one);
      expect(runtime.plans).toEqual([...prior.plans, runtime.state.plan]);
      expect(runtime.baselines).toEqual(prior.baselines);
      expect(runtime.snapshots).toEqual(prior.snapshots);
      expect(runtime.reviews).toEqual(prior.reviews);
      expect(runtime.attempts).toEqual(prior.attempts);
      expect(runtime.reviewLimits).toEqual(prior.reviewLimits);
      expect(runtime.reviewExpansions).toEqual(prior.reviewExpansions);
      const acceptedBytes = yield* f.fs.readFileString(f.statePath());
      expect(yield* reconcile()).toMatchObject({status: 'reconciled', replayed: true, delivery: 'pr'});
      expect(yield* f.fs.readFileString(f.statePath())).toBe(acceptedBytes);
      expect(
        yield* reconcile(taskRef, {one: {branch: 'feature/one', baseBranch: 'main'}}).pipe(Effect.result),
      ).toMatchObject({failure: {code: 'invalid-request'}});
      expect(yield* f.fs.readFileString(f.statePath())).toBe(acceptedBytes);
    }).pipe(run),
  );

  effectIt.effect('CLI reconciliation omits optional bindings and preserves existing phase authority', () =>
    Effect.gen(function* () {
      const f = yield* fixture(['one'], 'pr');
      yield* f.mutate('begin-phase', {phaseId: 'one'});
      const initial = yield* readNativeWorkflowState(f.config, 'native-run');
      if (!initial?.state.cycle) throw new Error('Expected the initial canonical cycle.');
      const prior = initial.state.cycle;
      const document = {
        ...f.document,
        objective: 'Reconcile the same approved phase without restating its runtime-owned branch binding.',
        review: {required: true, reason: 'Review the updated approved plan.'},
      };
      const sourceRoot = object(object(f.exported.source).root);
      const save = (ready: boolean, revision: unknown, review?: unknown) =>
        f
          .call({
            ...f.base('authoring'),
            command: 'save',
            document,
            ready,
            uri: sourceRoot.uri,
            expectedRevision: revision,
            ...(review ? {review} : {}),
          })
          .pipe(Effect.map(value => object(object(value).authoring)));
      const draft = yield* save(true, sourceRoot.revision);
      const ready = yield* save(true, object(draft.root).revision, {
        documentHash: nativeAuthoringDigest(document),
        outcome: 'accepted',
        blockingIssueCount: 0,
      });
      expect(ready).toMatchObject({readiness: 'ready'});
      const view = yield* readNativeTaskView(f.config, {runId: 'native-run', callerCwd: f.repo});
      expect(view.next.action).toBe('reconcile-plan');
      const taskRef = String(view.taskRef);
      const cliResults: Record<string, unknown>[] = [];
      const ignored = () => Effect.void;
      const taskCommands = makeNativeTaskActionCommands(
        ignored,
        ignored,
        ignored,
        ignored,
        ignored,
        ignored,
        ignored,
        ignored,
        ignored,
        ignored,
        options =>
          runNativeTaskAction(f.config, options).pipe(
            Effect.tap(value => Effect.sync(() => cliResults.push(object(value)))),
            Effect.asVoid,
          ),
      );
      const cli = Command.make('workflow-automation').pipe(Command.withSubcommands([taskCommands]));
      const args = [
        'task-action',
        'reconcile',
        '--run-id',
        'native-run',
        '--caller-cwd',
        f.repo,
        '--task-ref',
        taskRef,
        '--reason',
        'Reconcile the approved plan while preserving its existing phase binding.',
      ];
      const before = yield* f.fs.readFileString(f.statePath());
      const nullBindings = yield* Command.runWith(cli, {version: 'fixture'})([...args, '--bindings', 'null']).pipe(
        Effect.result,
      );
      expect(nullBindings._tag).toBe('Failure');
      expect(cliResults).toHaveLength(0);
      expect(yield* f.fs.readFileString(f.statePath())).toBe(before);
      yield* Command.runWith(cli, {version: 'fixture'})(args);
      expect(cliResults[0]).toMatchObject({status: 'reconciled', replayed: false});
      expect(yield* f.fs.readFileString(f.statePath())).not.toBe(before);
      const reconciled = yield* readNativeWorkflowState(f.config, 'native-run');
      const runtime = reconciled?.state.cycle;
      if (!runtime) throw new Error('Expected the reconciled canonical cycle.');
      expect(runtime.plans).toHaveLength(prior.plans.length + 1);
      expect(runtime.state.plan.phases[0]).toMatchObject({
        branch: prior.state.plan.phases[0]?.branch,
        baseBranch: prior.state.plan.phases[0]?.baseBranch,
      });
      expect(runtime.baselines).toEqual(prior.baselines);
      expect(runtime.snapshots).toEqual(prior.snapshots);
      expect(runtime.reviews).toEqual(prior.reviews);
      const acceptedBytes = yield* f.fs.readFileString(f.statePath());
      yield* Command.runWith(cli, {version: 'fixture'})(args);
      expect(cliResults[1]).toMatchObject({status: 'reconciled', replayed: true});
      expect(yield* f.fs.readFileString(f.statePath())).toBe(acceptedBytes);
    }).pipe(run),
  );

  effectIt.effect(
    'drops an unstarted phase with its baseline and review limit, and starts it fresh when it returns',
    () =>
      Effect.gen(function* () {
        const f = yield* replannable();
        yield* f.mutate('extend-reviews', {phaseId: 'one', reviewLimit: 9, userAuthority: 'Allow more review rounds.'});
        const first = (yield* f.cycle()).baselines.one;
        expect(first).toBeDefined();

        const drop = yield* f.replan('two');
        expect(yield* drop()).toMatchObject({
          status: 'reconciled',
          replayed: false,
          task: {next: {action: 'implement', phaseId: 'two'}},
        });
        const {baselines, reviewLimits, reviewExpansions} = yield* f.cycle();
        expect({baselines, reviewLimits, reviewExpansions}).toEqual({
          baselines: {},
          reviewLimits: {},
          reviewExpansions: [],
        });

        yield* f.fs.writeFileString(f.path.join(f.repo, 'source.ts'), 'export const fixture = "later";\n');
        yield* f.git(['commit', '-am', 'Later work']);
        const restore = yield* f.replan('one');
        expect(yield* restore()).toMatchObject({task: {next: {action: 'blocked', phaseId: 'one'}}});
        yield* f.mutate('resume-phase', {phaseId: 'one', reason: 'Start the returned phase.'});
        yield* f.mutate('begin-phase', {phaseId: 'one'});
        const returned = yield* f.cycle();
        expect(returned.baselines.one?.tree).not.toBe(first?.tree);
        expect(EffectString.trim((yield* f.git(['rev-parse', 'HEAD'])).stdout)).toBe(returned.baselines.one?.head);
        expect(nativeCyclePhaseReviewUsage(returned, 'one')).toEqual({count: 0, limit: 5, exhausted: false});
      }).pipe(run),
  );

  effectIt.effect('refuses to drop a pending phase that has a recorded snapshot and changes nothing', () =>
    Effect.gen(function* () {
      const f = yield* replannable();
      yield* f.fs.writeFileString(f.path.join(f.repo, 'source.ts'), 'export const fixture = "phase one";\n');
      yield* f.mutate('snapshot', {phaseId: 'one', snapshotId: 'one-review-1'});
      yield* f.mutate('invalidate', {phaseId: 'one', reason: 'The source needs a repair.'});
      yield* f.mutate('resume-phase', {phaseId: 'one', reason: 'The repair can start.'});
      expect((yield* f.cycle()).state.phases.one.status).toBe('pending');

      const drop = yield* f.replan('two');
      const before = yield* f.fs.readFileString(f.statePath());
      expect(yield* Effect.result(drop())).toMatchObject({
        failure: {
          code: 'invalid-cycle',
          message: expect.stringContaining('phase one'),
          next: {tool: 'workflow_task_view', arguments: {runId: 'native-run'}},
        },
      });
      expect(yield* f.fs.readFileString(f.statePath())).toBe(before);
    }).pipe(run),
  );

  effectIt.effect('asks for a new base of a kept phase that is based on the branch of a dropped phase', () =>
    Effect.gen(function* () {
      const f = yield* replannable(true);
      const drop = yield* f.replan('two');
      const before = yield* f.fs.readFileString(f.statePath());
      expect(yield* drop({})).toMatchObject({
        status: 'needs-planning',
        missingInputs: [expect.stringContaining('phase two')],
      });
      expect(yield* f.fs.readFileString(f.statePath())).toBe(before);
      expect(yield* drop()).toMatchObject({status: 'reconciled'});
      expect((yield* f.cycle()).state.plan.phases).toMatchObject([{id: 'two', baseBranch: 'main'}]);
    }).pipe(run),
  );

  effectIt.effect('points a refused compact confirmation that drops recorded work at the task view', () =>
    Effect.gen(function* () {
      const f = yield* nativeFixture();
      yield* f.init('native-run', 'skill-generation-v1', 'fixture', 'standard');
      const git = (...args: readonly string[]) => runCommandEffect('git', ['-C', f.repo, ...args]);
      yield* git('config', 'user.name', 'Fixture');
      yield* git('config', 'user.email', 'fixture@example.invalid');
      yield* git('add', 'source.ts');
      yield* git('commit', '-m', 'Fixture source');
      const action = (fields: Record<string, unknown>) =>
        runNativeTaskAction(f.config, {runId: 'native-run', callerCwd: f.repo, ...fields}).pipe(Effect.map(object));
      const confirm = (draft: Record<string, unknown>) =>
        action({
          command: 'compact-confirm',
          presentedIntentHash: String(draft.intentHash),
          userDecision: 'approve',
          userResponse: 'I approve this exact fixture plan.',
          baseBranch: 'main',
        });
      const draft = yield* action({
        command: 'compact-start',
        intent: {
          title: 'Refresh fixture data',
          currentBehavior: 'Expired fixture data is returned.',
          desiredChange: 'Expired fixture data is refreshed.',
          affectedPaths: ['source.ts'],
          acceptanceCriterion: 'Expired fixture data is refreshed.',
          verification: 'Observe the refresh.',
          eligibilityRationale: 'One file and one behavior.',
          eligibility: {status: 'eligible'},
          review: {required: false, reason: 'Routine fixture change.'},
        },
      });
      const admitted = yield* confirm(draft);
      yield* f.fs.writeFileString(f.path.join(f.repo, 'source.ts'), 'export const fixture = "refreshed";\n');
      yield* action({command: 'record-snapshot'});
      // The plan cites the inspected source, so the changed plan needs that source again.
      yield* git('checkout', 'source.ts');
      const loaded = object(
        object(
          yield* f.call({
            ...f.base('authoring'),
            command: 'load',
            uri: object(admitted.root).uri,
            detail: 'document',
          }),
        ).authoring,
      );
      const document = yield* Schema.decodeUnknownEffect(NativeAuthoringPlanDocumentSchema)(loaded.document);
      const expanded = yield* action({
        command: 'compact-expand',
        document: {
          ...document,
          current: {...document.current, components: ['Fixture source']},
          target: {...document.target, components: ['Fixture source']},
          phases: EffectArray.map(document.phases, phase => ({...phase, id: 'other'})),
          decisions: [
            {
              id: 'other-phase',
              question: 'Which phase does the work?',
              selection: 'no-better-alternative',
              selected: 'Another phase does the work.',
              alternatives: [],
              rationale: 'The first phase is dropped.',
              affectedPhases: ['other'],
              authority: 'orchestrator',
            },
          ],
        },
      });
      expect(yield* confirm(expanded).pipe(Effect.result)).toMatchObject({
        failure: {code: 'invalid-cycle', next: {tool: 'workflow_task_view', arguments: {runId: 'native-run'}}},
      });
    }).pipe(run),
  );
});
