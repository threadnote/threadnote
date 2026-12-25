import {Command} from 'effect/cli';
import type {CliRuntimeRunner, CliMutationRuntimeRunner} from './cli.js';
import {
  makeContextBriefCommand,
  makeContextHealthCommand,
  makeContextHealthRepairCommand,
  makeContextMaintainCommand,
  makeContextCheckCommand,
} from './workflow_cli.js';
import {makeContextMetadataCommand} from './maintenance_metadata_cli.js';
import {makeContextCorpusCommand} from './context_corpus_cli.js';
import {makeContextTopicCommand} from './topic_maintenance_cli.js';
import {runContextBrief} from '../context_brief/commands.js';
import {runContextHealth} from '../memory/context/health_commands.js';
import {runContextHealthAggregate, runContextHealthSchedule} from '../memory/context/health_aggregate_commands.js';
import {runContextHealthRepairApply, runContextHealthRepairPreview} from '../memory/context/health_repair_commands.js';
import {runContextMaintainCommand} from '../memory/context/maintenance.js';
import {runContextUnused} from '../memory/note_usage.js';
import {runMaintenanceMetadataApply, runMaintenanceMetadataPreview} from '../memory/maintenance/metadata_commands.js';
import {runContextCheck} from '../context_check/commands.js';
import {Effect, Option} from 'effect';
import * as EffectString from 'effect/String';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {SystemInfo} from '@threadnote/platform/system';
import {prefinishSessionId, readPrefinishCheck, type PrefinishRead} from '../context_check/prefinish.js';
import {CodeGraphCommandError} from '../code_graph/commands/error.js';
import {boolean, optionalPath, optionalString} from './cli/flags.js';
import {writeFinalCliOutput} from './cli/output.js';

export function makeContextRuntimeCommand(
  withRuntimeEffect: CliRuntimeRunner,
  withMutationRuntimeEffect: CliMutationRuntimeRunner,
) {
  const contextBrief = makeContextBriefCommand(options =>
    withMutationRuntimeEffect(config => runContextBrief(config, options)),
  );
  const contextHealth = makeContextHealthCommand(
    options => withRuntimeEffect(config => runContextHealth(config, options)),
    options => withRuntimeEffect(config => runContextHealthAggregate(config, options)),
    options => runContextHealthSchedule(options),
  );
  const contextHealthRepair = makeContextHealthRepairCommand(
    options => withRuntimeEffect(config => runContextHealthRepairPreview(config, options)),
    options => withRuntimeEffect(config => runContextHealthRepairApply(config, options)),
  );
  const contextMetadata = makeContextMetadataCommand(
    options => withRuntimeEffect(config => runMaintenanceMetadataPreview(config, options)),
    options => withRuntimeEffect(config => runMaintenanceMetadataApply(config, options)),
  );
  const contextMaintain = makeContextMaintainCommand(options =>
    withRuntimeEffect(config => runContextMaintainCommand(config, options)),
  );
  const contextCheck = makeContextCheckCommand(options =>
    withRuntimeEffect(config => runContextCheck(config, options)),
  );
  return Command.make('context').pipe(
    Command.withDescription('Collect the notes and the repository state for one task'),
    Command.withSubcommands([
      makeContextCorpusCommand(withRuntimeEffect),
      contextBrief,
      contextHealth,
      contextHealthRepair,
      contextMetadata,
      contextCheck,
      makeContextPrefinishCommand(withRuntimeEffect),
      contextMaintain,
      makeContextTopicCommand(withRuntimeEffect),
      makeContextUnusedCommand(withRuntimeEffect),
    ]),
  );
}

const runPrefinishCommand = Effect.fn('contextPrefinish.command')(function* (
  config: RuntimeConfig,
  options: {
    readonly base?: string;
    readonly cwd?: string;
    readonly json: boolean;
    readonly project?: string;
    readonly session?: string;
  },
) {
  const system = yield* SystemInfo;
  const trimmed = (value: string | undefined) => (value === undefined ? '' : EffectString.trim(value));
  const sessionId = prefinishSessionId(options.session, system.environment());
  const read: PrefinishRead = yield* readPrefinishCheck(config, {
    cwd: trimmed(options.cwd) || system.currentDirectory(),
    output: options.json ? 'json' : 'text',
    ...(trimmed(options.base) === '' ? {} : {base: trimmed(options.base)}),
    ...(trimmed(options.project) === '' ? {} : {project: trimmed(options.project)}),
    ...Option.match(sessionId, {onNone: () => ({}), onSome: value => ({sessionId: value})}),
  });
  if ('unavailable' in read)
    return yield* CodeGraphCommandError.make({
      message:
        read.indexCommand === undefined ? read.unavailable : `${read.unavailable} Run \`${read.indexCommand}\` first.`,
    });
  yield* writeFinalCliOutput(options.json ? JSON.stringify(read.report) : read.text);
});

function makeContextPrefinishCommand(withRuntime: CliRuntimeRunner) {
  return Command.make(
    'prefinish',
    {
      base: optionalString('base', 'Base commit or ref; defaults to the merge base of HEAD with the default branch'),
      cwd: optionalPath('cwd', 'Repository or worktree directory; defaults to the current directory'),
      json: boolean('json', 'Emit versioned machine-readable JSON'),
      project: optionalString('project', 'Configured project whose scoped graph and memories to read'),
      session: optionalString(
        'session',
        'Host session id whose captured test runs count; defaults to CLAUDE_CODE_SESSION_ID, else CURSOR_CONVERSATION_ID',
      ),
    },
    options => withRuntime(config => runPrefinishCommand(config, options)),
  ).pipe(
    Command.withDescription(
      'Check the worktree diff before finishing: changed symbols, call sites, covering tests with run status, cited memories',
    ),
  );
}

function makeContextUnusedCommand(withRuntime: CliRuntimeRunner) {
  return Command.make(
    'unused',
    {
      deleteRecord: boolean('delete-record', 'Delete the local record of note use, which then starts again'),
      project: optionalString('project', 'Project whose notes to list'),
    },
    options => withRuntime(config => runContextUnused(config, options)),
  ).pipe(
    Command.withDescription('List the durable notes of a project that had no use on this computer in the last 90 days'),
  );
}
