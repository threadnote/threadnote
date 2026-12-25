import {Console, Effect} from 'effect';
import {Command} from 'effect/cli';
import {getInvocationCwd} from '@threadnote/platform/paths';
import {parseResourceId} from '@threadnote/store/resource-id';
import {canArchiveNote} from '../memory/archive.js';
import {runForget} from '../memory/commands.js';
import {runRetireHandoffs} from '../memory/handoff_retirement.js';
import {runMigrateWorkflowRecords} from '../migration/workflow_records.js';
import type {CliMutationRuntimeRunner} from './cli.js';
import {argument, boolean} from './cli/flags.js';

export const makeForgetCommand = (withRuntime: CliMutationRuntimeRunner) =>
  Command.make(
    'forget',
    {
      dryRun: boolean('dry-run', 'Print the native delete without running it'),
      recursive: boolean('recursive', 'Delete a folder and all notes in it'),
      uri: argument('uri', 'threadnote:// URI to remove'),
    },
    ({uri, ...options}) =>
      withRuntime(config =>
        Effect.gen(function* () {
          // Only the stored note tells if the archive can keep it, so look before the removal.
          const archivable = !options.dryRun && (yield* canArchiveNote(config, uri));
          const contents = yield* runForget(config, uri, options);
          if (options.dryRun) return;
          yield* Console.log(
            `Removed ${parseResourceId(uri).canonicalUri}${contents === undefined ? '' : ` with ${contents}`}.` +
              (archivable
                ? '\nNext time, to keep the text of a note, use threadnote archive <address> instead of forget.'
                : ''),
          );
        }),
      ),
  ).pipe(
    Command.withDescription(
      'Delete a note on this computer permanently (a folder needs --recursive); archive keeps the text of a personal note',
    ),
  );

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
  ).pipe(Command.withDescription('Archive old handoffs; in a Git repository, also check its branches'));
