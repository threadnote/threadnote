import {Effect} from 'effect';
import {Command} from 'effect/cli';
import {getInvocationCwd} from '@threadnote/platform/paths';
import {runRetireHandoffs} from '../memory/handoff_retirement.js';
import {runMigrateWorkflowRecords} from '../migration/workflow_records.js';
import type {CliMutationRuntimeRunner} from './cli.js';
import {boolean} from './cli/flags.js';

export const makeMigrateWorkflowRecordsCommand = (withRuntime: CliMutationRuntimeRunner) =>
  Command.make(
    'migrate-workflow-records',
    {
      apply: boolean('apply', 'Perform the migration; without this, prints a dry run'),
      undo: boolean('undo', 'Move the records back into memories'),
    },
    options => withRuntime(config => runMigrateWorkflowRecords(config, options)),
  ).pipe(Command.withDescription('Move records of workflow runs out of memories; their addresses do not change'));

export const makeRetireHandoffsCommand = (withRuntime: CliMutationRuntimeRunner) =>
  Command.make(
    'retire-handoffs',
    {apply: boolean('apply', 'Archive the handoffs; without this, prints a dry run')},
    options =>
      withRuntime(config =>
        Effect.flatMap(getInvocationCwd(), cwd => runRetireHandoffs(config, {apply: options.apply, cwd})),
      ),
  ).pipe(Command.withDescription('Archive old handoffs; run it in a repository to also use its branches'));
