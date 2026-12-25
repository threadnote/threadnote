import {Console, Effect} from 'effect';
import {Command} from 'effect/cli';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {repairRegisteredAgentAdapters} from '../agent_integration/adapter_actions.js';
import {repairAgentIntegrations} from '../agent_integration/index.js';
import type {CliRuntimeRunner} from '../effect/cli.js';
import {applyHookDefaults} from '../hook_defaults.js';
import {CODE_GRAPH_ENV, isCodeGraphOn, writeCodeGraphSetting} from './setting.js';

/** Store the setting, then give the installed agents the skills, instructions and hooks of that mode. */
const runCodeGraphSetting = Effect.fn('codeGraphSetting.command')(function* (config: RuntimeConfig, enabled: boolean) {
  yield* writeCodeGraphSetting(config.agentContextHome, enabled);
  const {codeGraph: _previous, ...base} = config;
  const on = yield* isCodeGraphOn(config.agentContextHome);
  const next: RuntimeConfig = on ? base : {...base, codeGraph: 'off'};
  yield* repairAgentIntegrations(next, false).pipe(
    Effect.andThen(repairRegisteredAgentAdapters(next, false, {skipCodexMcp: true})),
    Effect.catch(error =>
      Console.warn(`Could not update the agent skills (${String(error)}). Run \`threadnote repair\`.`),
    ),
  );
  yield* applyHookDefaults(next, {dryRun: false});
  if (on !== enabled)
    yield* Console.warn(`${CODE_GRAPH_ENV}=${on ? 'on' : 'off'} in this environment overrides the stored setting.`);
  yield* Console.log(
    on
      ? 'Code graph: on. Run `threadnote graph index` in a repository to build its graph, and restart your agents.'
      : 'Code graph: off. Threadnote starts no graph work. Restart your agents. Existing graph data stays; to see its size, run `threadnote graph purge --all`, and to delete it, run `threadnote graph purge --all --apply`.',
  );
});

export const makeCodeGraphSettingCommands = (withRuntime: CliRuntimeRunner) =>
  [
    Command.make('enable', {}, () => withRuntime(config => runCodeGraphSetting(config, true))).pipe(
      Command.withDescription('Turn the code graph on: graph tools, background graph builds, and graph evidence'),
    ),
    Command.make('disable', {}, () => withRuntime(config => runCodeGraphSetting(config, false))).pipe(
      Command.withDescription('Turn the code graph off (default). Existing graph data stays'),
    ),
  ] as const;
