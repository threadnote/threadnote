import {Console, Effect} from 'effect';
import {Argument, Command} from 'effect/cli';
import {getAgentAdapter} from '../agent_integration/adapters.js';
import {
  GuidanceError,
  renderGuidanceResult,
  runGuidanceImport,
  runGuidanceProject,
  runGuidanceRemove,
  runGuidanceStatus,
} from '../guidance/index.js';
import type {CliRuntimeRunner} from './cli.js';
import {boolean, optionalPath, repeatedString, requiredString} from './cli/flags.js';

export const guidanceCommandMetadata = {
  productionLog: {
    subcommands: {import: 'requires-apply', project: 'requires-apply', remove: 'requires-apply', status: 'never'},
  },
} as const;

export function makeGuidanceCommand(withRuntime: CliRuntimeRunner) {
  const surface = Argument.String('surface').pipe(
    Argument.withDescription('Agent surface from `threadnote agents list`'),
  );
  const adapterFor = (selector: string) => {
    const adapter = getAgentAdapter(selector);
    if (!adapter) throw new Error(`Unknown surface ${selector}; run threadnote agents list.`);
    if (!adapter.guidance) throw new Error(`${selector} does not declare project guidance support.`);
    return adapter;
  };
  const importCommand = Command.make(
    'import',
    {
      apply: boolean('apply', 'Create or reuse a private candidate review'),
      cwd: optionalPath('cwd', 'Project root'),
      json: boolean('json', 'Emit JSON'),
      project: requiredString('project', 'Project namespace'),
      surface,
    },
    ({surface, json, ...options}) =>
      withRuntime(config =>
        Effect.try({try: () => adapterFor(surface), catch: cause => GuidanceError.make({message: String(cause)})}).pipe(
          Effect.flatMap(adapter => runGuidanceImport(config, adapter, options)),
          Effect.flatMap(value => Console.log(renderGuidanceResult(value, json))),
        ),
      ),
  ).pipe(Command.withDescription('Import project guidance files as notes to review'));
  const projectCommand = Command.make(
    'project',
    {
      apply: boolean('apply', 'Write the managed project-guidance block'),
      cwd: optionalPath('cwd', 'Project root'),
      force: boolean('force', 'Replace only a conflicting managed block'),
      json: boolean('json', 'Emit JSON'),
      memory: repeatedString('memory', 'Active durable memory URI; repeat'),
      project: requiredString('project', 'Project namespace'),
      surface,
    },
    ({surface, json, ...options}) =>
      withRuntime(config =>
        Effect.try({try: () => adapterFor(surface), catch: cause => GuidanceError.make({message: String(cause)})}).pipe(
          Effect.flatMap(adapter => runGuidanceProject(config, adapter, options)),
          Effect.flatMap(value => Console.log(renderGuidanceResult(value, json))),
        ),
      ),
  ).pipe(Command.withDescription('Write reviewed notes into the guidance file of the project'));
  const status = Command.make(
    'status',
    {
      cwd: optionalPath('cwd', 'Project root'),
      json: boolean('json', 'Emit JSON'),
      project: requiredString('project', 'Project namespace'),
      surface,
    },
    ({surface, json, project, cwd}) =>
      withRuntime(config =>
        Effect.try({try: () => adapterFor(surface), catch: cause => GuidanceError.make({message: String(cause)})}).pipe(
          Effect.flatMap(adapter => runGuidanceStatus(config, adapter, project, cwd)),
          Effect.flatMap(value => Console.log(renderGuidanceResult(value, json))),
        ),
      ),
  ).pipe(Command.withDescription('Show whether the project guidance is current'));
  const remove = Command.make(
    'remove',
    {
      apply: boolean('apply', 'Remove only the receipt-proven managed block'),
      cwd: optionalPath('cwd', 'Project root'),
      force: boolean('force', 'Remove a changed or missing managed block while preserving unmanaged text'),
      json: boolean('json', 'Emit JSON'),
      project: requiredString('project', 'Project namespace'),
      surface,
    },
    ({surface, json, ...options}) =>
      withRuntime(config =>
        Effect.try({try: () => adapterFor(surface), catch: cause => GuidanceError.make({message: String(cause)})}).pipe(
          Effect.flatMap(adapter => runGuidanceRemove(config, adapter, options)),
          Effect.flatMap(value => Console.log(renderGuidanceResult(value, json))),
        ),
      ),
  ).pipe(Command.withDescription('Remove the guidance block that Threadnote wrote'));
  return Command.make('guidance').pipe(
    Command.withDescription('Exchange project guidance files, such as AGENTS.md, with notes'),
    Command.withSubcommands([importCommand, projectCommand, status, remove]),
  );
}
