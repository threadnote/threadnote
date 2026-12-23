import {Command, Flag} from 'effect/cli';
import {cursorCloudRuntimeConfig, runCursorCloudStart, runCursorCloudVerify} from '../cursor/cloud.js';
import type {CliRuntimeRunner} from './cli.js';
import {boolean, optionalString, repeatedString, requiredPath, requiredString} from './cli/flags.js';

export function makeCursorCloudVerifyCommand(withRuntime: CliRuntimeRunner) {
  return Command.make(
    'verify',
    {
      agentId: optionalString('agent-id', 'Stable identity; defaults to the saved personal profile'),
      user: optionalString('user', 'Stable Threadnote user; defaults to the saved personal profile'),
      cwd: requiredPath('cwd', 'Cursor Cloud checkout path used for local code-graph inspection'),
      json: boolean('json', 'Print a machine-readable verification receipt'),
      mode: makeCursorCloudModeFlag(),
      teams: repeatedString(
        'team',
        'Restrict verification to these shares; otherwise use environment selection or discover registered shares',
      ),
    },
    ({agentId, user, ...options}) =>
      withRuntime(config => runCursorCloudVerify(cursorCloudRuntimeConfig(config, {agentId, user}), options)),
  ).pipe(Command.withDescription('Verify the Cursor Cloud runtime, share, and local graph checkout'));
}

export function makeCursorCloudStartCommand(withRuntime: CliRuntimeRunner) {
  return Command.make(
    'start',
    {
      agentId: optionalString('agent-id', 'Stable identity; defaults to the saved personal profile'),
      user: optionalString('user', 'Stable Threadnote user; defaults to the saved personal profile'),
      cwd: requiredPath('cwd', 'Existing personal Cursor checkout'),
      json: boolean('json', 'Print a machine-readable verification receipt'),
      teams: repeatedString(
        'team',
        'Restrict startup to these shares; otherwise use environment selection or discover registered shares',
      ),
    },
    ({agentId, user, cwd, json, teams}) =>
      withRuntime(config =>
        runCursorCloudStart(cursorCloudRuntimeConfig(config, {agentId, user}), {
          cwd,
          json,
          ...(teams.length ? {teams} : {}),
        }),
      ),
  );
}

export function makeCursorCloudIdentityFlags(
  defaultString: (name: string, description: string, value: string) => Flag.Flag<string>,
  optionalString: (name: string, description: string) => Flag.Flag<string | undefined>,
) {
  return {
    agentId: optionalString(
      'agent-id',
      'Stable agent identity; defaults to the saved Personal Cursor Cloud profile or cursor-cloud',
    ),
    team: defaultString('team', 'Shared-memory team reserved for Cursor Cloud', 'cursor-cloud'),
    user: optionalString(
      'user',
      'Stable Threadnote user identity; defaults to the saved Personal Cursor Cloud profile or cursor-cloud',
    ),
  } as const;
}

/** Personal is the only mode. A script that still names a removed mode gets this error and no other change. */
export function makeCursorCloudModeFlag() {
  return requiredString('mode', 'Cursor Cloud memory mode; personal is the only one').pipe(
    Flag.filter(
      mode => mode === 'personal',
      mode =>
        mode === 'org' || mode === 'remote-hybrid'
          ? `personal. The mode ${mode} was removed with the organization memory service`
          : 'personal',
    ),
    Flag.withDefault('personal'),
  );
}
