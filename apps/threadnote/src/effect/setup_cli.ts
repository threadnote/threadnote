import {Effect} from 'effect';
import {Argument, Command} from 'effect/cli';
import {getAgentAdapter} from '../agent_integration/adapters.js';
import {runSetup, SetupOperationError} from '../setup/index.js';
import type {CliRuntimeRunner} from './cli.js';
import {boolean, devSkillsFlag, optionalChoice, optionalPath, optionalString, repeatedString} from './cli/flags.js';

export const setupCommandMetadata = {productionLog: {mode: 'requires-apply'}} as const;

export function makeSetupCommand(withRuntime: CliRuntimeRunner) {
  return Command.make(
    'setup',
    {
      apply: boolean('apply', 'Execute the setup plan; otherwise preview it'),
      devSkills: devSkillsFlag(),
      noDevSkills: boolean('no-dev-skills', 'Persist disabled development workflow enrollment'),
      cwd: optionalPath('cwd', 'Repository path; defaults to the current working directory'),
      graphProject: optionalString(
        'graph-project',
        'Configured graph project to index; with --graph-root, the name of the scope to save (default: last root folder)',
      ),
      graphRoots: repeatedString(
        'graph-root',
        'Index only this repository-relative component root and its dependencies, not the full repository; repeatable',
      ),
      scope: optionalChoice('scope', ['user', 'project', 'local'], 'Managed JSON surface installation scope'),
      surface: Argument.String('surface').pipe(Argument.withDescription('Agent surface from `threadnote agents list`')),
      undo: boolean('undo', 'Preview receipt-owned rollback; combine with --apply to execute it'),
    },
    ({surface, ...options}) =>
      withRuntime(
        Effect.fn(function* (config) {
          const adapter = getAgentAdapter(surface);
          if (!adapter)
            return yield* SetupOperationError.make({
              message: `Unknown surface ${surface}; run threadnote agents list.`,
            });
          yield* runSetup(config, adapter, options);
        }),
      ),
  ).pipe(Command.withDescription('Preview or apply one resumable local Threadnote setup plan'));
}
