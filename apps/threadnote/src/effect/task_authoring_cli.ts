import {Console, Effect, FileSystem, Path, Record} from 'effect';
import {Command} from 'effect/cli';
import {integerFlag, optional, optionalChoice, optionalString, requiredChoice, requiredPath} from './cli/flags.js';
import type {CliRuntimeRunner} from './cli.js';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {cliRefusalMessage} from '../workflow_automation/busy_refusal.js';
import {withShortRefs} from '../workflow_automation/short_refs.js';
import {runNativeTaskAuthoring} from '../workflow_automation/task_authoring.js';
import {WorkflowAutomationError, workflowAutomationErrorEnvelope} from '@threadnote/workflow-automations/contracts';

/** An actionable refusal also prints its rule and next command as one JSON line before failing. */
const printWorkflowRefusal = (error: WorkflowAutomationError) => {
  if (error.gate === undefined && error.detail === undefined && error.next === undefined) return Effect.void;
  const envelope = workflowAutomationErrorEnvelope(error);
  return Console.log(JSON.stringify({...envelope, message: cliRefusalMessage(envelope.message, error.next)}));
};

/** Print a task result as one JSON line; an actionable refusal also prints its rule and next command. */
export const printTaskResult =
  (config: RuntimeConfig) =>
  <A extends object, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      withShortRefs(config),
      Effect.flatMap(value => Console.log(JSON.stringify(value))),
      Effect.tapError(printWorkflowRefusal),
    );

export const makeNativeTaskAuthoringCommand = (withRuntime: CliRuntimeRunner) =>
  Command.make(
    'task-author',
    {
      command: requiredChoice(
        'operation',
        ['start', 'read', 'save', 'decide', 'admit', 'share', 'job'],
        'Business authoring action',
      ),
      callerCwd: requiredPath('caller-cwd', 'Original checkout'),
      featureName: optionalString('feature-name', 'Stable feature name; start only'),
      kind: optionalChoice('kind', ['spec', 'plan'], 'Document kind; start only'),
      contentFile: optionalString(
        'content-file',
        'Business JSON file; a relative path starts at the checkout root; start without it returns an example; start and save only',
      ),
      saveMode: optionalChoice(
        'save-mode',
        ['background'],
        'Submit an exact save to the durable native job worker; start and save only',
      ),
      installationTarget: optionalString(
        'installation-target',
        'Installed target; required for start, also used by job resume',
      ),
      graphProject: optionalString('graph-project', 'Configured graph project for a new authoring task; start only'),
      workflowProfile: optionalChoice(
        'workflow-profile',
        ['standard', 'strict'],
        'Dev-cycle profile for a new task; strict keeps every bookkeeping gate; start only',
      ),
      authoringRef: optionalString(
        'authoring-ref',
        'Opaque current authoring continuation; read, save, decide, admit and share',
      ),
      team: optionalString('team', 'Writable shared team for plan publication; share only'),
      jobRef: optionalString('job-ref', 'Opaque accepted semantic authoring job continuation; job only'),
      jobOperation: optionalChoice(
        'job-operation',
        ['status', 'result', 'cancel', 'resume'],
        'Operate on one job; job only',
      ),
      specRef: optionalString(
        'spec-ref',
        'Current ready specification reference for plan start, or for plan save to re-pin; start and save only',
      ),
      detail: optionalChoice('detail', ['summary', 'document'], 'Read full authored content on request; read only'),
      userDecision: optionalChoice(
        'decision',
        ['approve', 'reject', 'defer'],
        'Caller-provided human decision; decide only',
      ),
      userResponse: optionalString(
        'response',
        'Caller-provided response to the complete displayed document; decide only',
      ),
      delivery: optionalChoice(
        'delivery',
        ['local', 'commit', 'pr'],
        'Approved plan delivery mode: local, commit, or pr; admit only, fixed at admission',
      ),
      reviewOutcome: optionalChoice(
        'review-outcome',
        ['accepted', 'changes-requested'],
        'Actual independent document review; decide only',
      ),
      blockingIssueCount: optional(integerFlag('blocking-issues')),
      bindingsFile: optionalString('bindings-file', 'Business phase branch/base choices; admit only'),
    },
    options =>
      withRuntime(config =>
        Effect.gen(function* () {
          const {reviewOutcome, blockingIssueCount, bindingsFile, jobOperation, ...fields} = options;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const bindings = bindingsFile
            ? yield* fs
                .readFileString(
                  path.isAbsolute(bindingsFile) ? bindingsFile : path.join(options.callerCwd, bindingsFile),
                )
                .pipe(
                  Effect.flatMap(value =>
                    Effect.try({
                      try: () => JSON.parse(value) as unknown,
                      catch: () =>
                        WorkflowAutomationError.make({
                          code: 'invalid-request',
                          message: 'Provide business branch/base choices as JSON.',
                        }),
                    }),
                  ),
                )
            : undefined;
          return yield* runNativeTaskAuthoring(config, {
            ...Record.filter(fields, value => value !== undefined),
            ...(jobOperation === undefined ? {} : {operation: jobOperation}),
            ...(reviewOutcome === undefined ? {} : {review: {outcome: reviewOutcome, blockingIssueCount}}),
            ...(bindings === undefined ? {} : {bindings}),
          });
        }).pipe(printTaskResult(config)),
      ),
  ).pipe(
    Command.withDescription(
      'Author, read, approve and admit standard business documents through current task continuations',
    ),
  );
