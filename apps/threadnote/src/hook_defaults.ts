import {Array as EffectArray, Console, Effect, FileSystem, Option, Path, Predicate, Schema} from 'effect';
import * as EffectString from 'effect/String';
import {errorMessage} from '@threadnote/platform/errors';
import {expandPath} from '@threadnote/platform/paths';
import {SystemInfo} from '@threadnote/platform/system';
import {codeGraphEnabled, type RuntimeConfig} from '@threadnote/workspace/config';
import {resolveAgentHostPaths} from './agent_integration/host_paths.js';
import {atomicAgentWrite} from './agent_integration/index.js';
import {
  isUserMcpReceipt,
  readAgentIntegrationRegistry,
  type AgentIntegrationMcpReceipt,
} from './agent_integration/registry.js';
import {CODEX_HOOK_REVIEW, hasCurrentCodexHooks, hasManagedCodexHooks} from './codex/hooks.js';
import {CLAUDE_SETTINGS_PATH, CODEX_HOOKS_PATH, CURSOR_HOOKS_PATH, THREADNOTE_MCP_NAME} from './constants.js';
import {hasCurrentCursorHooks, hasManagedCursorHooks} from './cursor/hooks.js';
import {hasCurrentClaudeHooks, hasManagedClaudeHooks, runHooksInstall} from './hooks.js';
import {captureConsole} from './effect/console.js';
import {resolveCodexSetupHome} from './mcp/codex_broker_rotation.js';
import {hasUserScopeClaudeMcp, isPersonalThreadnoteHome, runVerifiedMcpInstall} from './mcp/install.js';
import {hasCurrentOmpHooks, hasManagedOmpHooks} from './omp_hooks.js';
import {notifyHookChangesByAutomaticUpdate} from './release/auto_update.js';
import {withSetupMutationLock} from './setup/lock.js';
import type {AgentClient, DoctorCheck, HooksInstallOptions, McpInstallOptions} from './types.js';
import {parseJsonConfigObject, readFileIfExists} from './utils.js';

/** The agents with user hooks. Copilot has none. */
export const HOOK_CLIENTS = ['claude', 'codex', 'cursor', 'omp'] as const satisfies readonly AgentClient[];
export type HookClient = (typeof HOOK_CLIENTS)[number];

const includesClient = (names: readonly string[], client: string) => EffectArray.some(names, name => name === client);

export const hookFilePath = Effect.fn('hooks.filePath')(function* (client: HookClient, hostRoot?: string) {
  switch (client) {
    case 'claude':
      return yield* expandPath(CLAUDE_SETTINGS_PATH);
    case 'codex':
      return yield* expandPath(CODEX_HOOKS_PATH);
    case 'cursor':
      return yield* expandPath(CURSOR_HOOKS_PATH);
    case 'omp':
      return (yield* resolveAgentHostPaths('omp', hostRoot))!.hookPath;
  }
});

export const hasCurrentHooks = Effect.fn('hooks.hasCurrent')(function* (
  config: RuntimeConfig,
  client: AgentClient,
  hostRoot?: string,
) {
  const codeGraph = codeGraphEnabled(config);
  if (client === 'claude') return yield* hasCurrentClaudeHooks(codeGraph);
  if (client === 'codex') return yield* hasCurrentCodexHooks(codeGraph);
  if (client === 'cursor') return yield* hasCurrentCursorHooks(codeGraph);
  if (client === 'omp') return yield* hasCurrentOmpHooks(hostRoot);
  return false;
});

export const hasManagedHooks = Effect.fn('hooks.hasManaged')(function* (client: AgentClient, hostRoot?: string) {
  if (client === 'claude') return yield* hasManagedClaudeHooks();
  if (client === 'codex') return yield* hasManagedCodexHooks();
  if (client === 'cursor') return yield* hasManagedCursorHooks();
  if (client === 'omp') return yield* hasManagedOmpHooks(hostRoot);
  return false;
});

class HookOptOutError extends Schema.TaggedError<HookOptOutError, {readonly brand: unique symbol}>()(
  'HookOptOutError',
  {message: Schema.String},
) {}

/** The choice of the user of this account. It applies to each Threadnote home, so it is always in the personal one. */
const hookOptOutPath = Effect.gen(function* () {
  return (yield* Path.Path).join((yield* SystemInfo).homeDirectory, '.threadnote', 'integrations', 'hooks.json');
});

/** The file content and its agents. A link and an invalid file are an error, because they hide a choice of the user. */
const readHookOptOutFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* hookOptOutPath;
  return yield* Effect.gen(function* () {
    if (Option.isSome(yield* fs.readLink(file).pipe(Effect.option))) return yield* Effect.fail('link');
    if (!(yield* fs.exists(file))) return {content: undefined, optOut: []};
    const content = yield* fs.readFileString(file);
    const parsed = yield* Effect.try({try: (): unknown => JSON.parse(content), catch: () => 'invalid'});
    return Predicate.isObject(parsed) &&
      parsed.version === 1 &&
      EffectArray.isArray(parsed.optOut) &&
      EffectArray.every(parsed.optOut, Predicate.isString)
      ? {content, optOut: parsed.optOut}
      : yield* Effect.fail('invalid');
  }).pipe(
    Effect.mapError(() =>
      HookOptOutError.make({
        message:
          `${file} is not a valid hook settings file. To replace it for all agents, run ` +
          'threadnote install --with-hooks or threadnote install --no-hooks.',
      }),
    ),
  );
});

/** The agents for which the user turned automatic hooks off. */
export const readHookOptOuts = Effect.map(readHookOptOutFile, file => file.optOut);

export const hooksAreOff = (client: string) => Effect.map(readHookOptOuts, names => includesClient(names, client));

/** The caller holds the setup mutation lock. Only a choice for all agents replaces an invalid file. */
const setHookOptOut = Effect.fn('hooks.setOptOut')(function* (clients: readonly HookClient[], off: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* hookOptOutPath;
  const recorded = yield* clients.length < HOOK_CLIENTS.length
    ? readHookOptOutFile
    : readHookOptOutFile.pipe(
        Effect.catch(() => fs.remove(file, {force: true}).pipe(Effect.as({content: undefined, optOut: []}))),
      );
  const others = EffectArray.filter(recorded.optOut, name => !includesClient(clients, name));
  const optOut = off ? [...others, ...clients] : others;
  if (recorded.content !== undefined && recorded.optOut.length === optOut.length) return;
  yield* atomicAgentWrite(file, `${JSON.stringify({version: 1, optOut}, undefined, 2)}\n`, 0o600, recorded);
});

const hookClients = (agent: AgentClient | undefined) =>
  EffectArray.filter(HOOK_CLIENTS, client => agent === undefined || agent === client);

/** Records `--no-hooks` or `--with-hooks` before the command changes anything, so that a later failure keeps it. */
export const recordHookChoice = (config: RuntimeConfig, choice: 'off' | 'on', agent?: AgentClient) => {
  const clients = hookClients(agent);
  return clients.length === 0
    ? Effect.void
    : withSetupMutationLock(config.agentContextHome, setHookOptOut(clients, choice === 'off'));
};

export const turnOnCommand = (client: string) => `threadnote install-hooks ${client} --apply`;
const removalCommand = (client: HookClient) => `threadnote install-hooks ${client} --remove --apply`;

interface HookDefaultsOptions {
  /** One agent; without it, each agent with hooks. A preview for one agent shows the result of its installation. */
  readonly agent?: AgentClient;
  /** The choice of this command, which `recordHookChoice` stored, except in a preview. */
  readonly choice?: 'off' | 'on';
  readonly dryRun: boolean;
  /** Also names the agents that are opted out. */
  readonly reportOptOut?: boolean;
}

/**
 * Adds missing managed user hooks to connected agents and refreshes existing ones. An opted-out agent is not touched. A
 * failure gives a warning and never fails the command. The caller must not hold the setup mutation lock.
 */
export const applyHookDefaults = Effect.fn('hooks.applyDefaults')(function* (
  config: RuntimeConfig,
  options: HookDefaultsOptions,
) {
  const {agent, choice, dryRun} = options;
  const clients = hookClients(agent);
  if (clients.length === 0) return;
  const added: HookClient[] = [];
  const notices: string[] = [];
  const without: HookClient[] = [];
  const step = Effect.gen(function* () {
    const off = choice === 'off' ? clients : choice === 'on' ? [] : yield* readHookOptOuts;
    const registry = yield* readAgentIntegrationRegistry(config);
    for (const client of clients) {
      // A preview of an installation has no receipt yet.
      const receipt =
        dryRun && agent !== undefined && choice !== 'off'
          ? {
              hostRoot: client === 'codex' ? yield* resolveCodexSetupHome() : undefined,
              name: THREADNOTE_MCP_NAME,
              repair: true,
            }
          : registry?.hosts[client]?.mcp;
      yield* Effect.gen(function* () {
        if (!includesClient(off, client)) {
          const result = yield* applyHookDefault(config, client, receipt, dryRun);
          if (result === 'added') added.push(client);
          if (client === 'codex' && (result === 'added' || result === 'updated')) notices.push(`${CODEX_HOOK_REVIEW}.`);
          if (result === undefined) without.push(client);
        } else if (choice === 'off') yield* reportRemainingHooks(client, receipt);
      }).pipe(Effect.catch(error => Console.warn(`WARN The ${client} hooks were not changed: ${errorMessage(error)}`)));
    }
    if (choice === 'on' && without.length === clients.length)
      yield* Console.log(
        `No connected agent can get hooks automatically. To install them: ${turnOnCommand('<agent>')}`,
      );
    const named = EffectArray.filter(clients, client => includesClient(off, client));
    if (options.reportOptOut && named.length > 0)
      yield* Console.log(
        `Threadnote ${dryRun && choice === 'off' ? 'would not' : 'does not'} install or update hooks for ` +
          `${EffectArray.join(named, ', ')}. To turn them on: ${turnOnCommand(named.length === 1 ? named[0] : '<agent>')}`,
      );
  });
  yield* (dryRun ? step : withSetupMutationLock(config.agentContextHome, step)).pipe(
    Effect.catch(error => Console.warn(`WARN Agent hooks were not changed: ${errorMessage(error)}`)),
  );
  if (added.length > 0)
    notices.push(
      `The update added hooks to ${EffectArray.join(added, ', ')}. To see how to remove them, run threadnote update --status.`,
    );
  if (!dryRun) yield* notifyHookChangesByAutomaticUpdate(notices);
});

const reportRemainingHooks = Effect.fn('hooks.reportRemaining')(function* (
  client: HookClient,
  receipt: AgentIntegrationMcpReceipt | undefined,
) {
  if (yield* hasManagedHooks(client, client === 'omp' ? receipt?.hostRoot : undefined))
    yield* Console.log(`The existing ${client} hooks stay. To remove them: ${removalCommand(client)}`);
});

/** `undefined` when only the direct command can add hooks to this agent. */
const applyHookDefault = Effect.fn('hooks.applyDefault')(function* (
  config: RuntimeConfig,
  client: HookClient,
  receipt: AgentIntegrationMcpReceipt | undefined,
  dryRun: boolean,
) {
  const hostRoot = client === 'omp' ? receipt?.hostRoot : undefined;
  if (yield* hasCurrentHooks(config, client, hostRoot)) return 'present';
  const managed = yield* hasManagedHooks(client, hostRoot);
  if (!managed && !(yield* canAddHooks(config, client, receipt))) return undefined;
  // The output of the installer can hold file content of the user.
  yield* captureConsole(
    runHooksInstall(config, client, {apply: !dryRun, automatic: true, dryRun, hostRoot, setupLockHeld: true}),
  );
  const action = dryRun ? `Would ${managed ? 'update' : 'add'}` : managed ? 'Updated' : 'Added';
  yield* Console.log(
    `${action} Threadnote hooks for ${client}. To remove them: ${removalCommand(client)}` +
      (client === 'codex' ? `. ${CODEX_HOOK_REVIEW}.` : ''),
  );
  return managed ? 'updated' : 'added';
});

/** The receipt that the first repair writes for a user entry from before the registry: it has only these two fields. */
const isMigratedUserReceipt = ({name, repair, ...others}: AgentIntegrationMcpReceipt) =>
  name === THREADNOTE_MCP_NAME && !repair && JSON.stringify(others) === '{}';

/** Threadnote adds user hooks only to an agent that the personal home manages in its user configuration. */
const canAddHooks = Effect.fn('hooks.canAdd')(function* (
  config: RuntimeConfig,
  client: HookClient,
  receipt: AgentIntegrationMcpReceipt | undefined,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  if (
    system.platform === 'win32' ||
    receipt === undefined ||
    receipt.cwd !== undefined ||
    !(isUserMcpReceipt(receipt) || isMigratedUserReceipt(receipt)) ||
    !isPersonalThreadnoteHome(config.agentContextHome, system.homeDirectory, (...parts) => path.resolve(...parts))
  )
    return false;
  // An old registration does not say its scope, and Claude Code also finds one of a project.
  if (client === 'claude' && isMigratedUserReceipt(receipt)) return yield* hasUserScopeClaudeMcp();
  if (client !== 'codex' || receipt.hostRoot === undefined) return true;
  const real = (directory: string) => fs.realPath(directory).pipe(Effect.orElseSucceed(() => path.resolve(directory)));
  return (yield* real(receipt.hostRoot)) === (yield* real(path.dirname(yield* hookFilePath('codex'))));
});

interface HookState {
  readonly client: HookClient;
  readonly detail: string;
  /** The automatic step should have kept these hooks current, but they are not. */
  readonly needsAttention: boolean;
}

/** The live hook state of each connected agent, and of each other agent that has managed hooks. It writes nothing. */
export const readHookStates = Effect.fn('hooks.readStates')(function* (config: RuntimeConfig) {
  const off = yield* readHookOptOuts;
  const registry = yield* readAgentIntegrationRegistry(config);
  const {platform} = yield* SystemInfo;
  const states: HookState[] = [];
  for (const client of HOOK_CLIENTS) {
    const receipt = registry?.hosts[client]?.mcp;
    const hostRoot = client === 'omp' ? receipt?.hostRoot : undefined;
    const state = yield* Effect.gen(function* () {
      const managed = yield* hasManagedHooks(client, hostRoot);
      if (receipt === undefined && !managed) return undefined;
      const remove = `to remove them: ${removalCommand(client)}`;
      const turnOn = `to turn them on: ${turnOnCommand(client)}`;
      if (includesClient(off, client))
        return {
          client,
          detail: managed ? `not updated, by your choice; ${turnOn}; ${remove}` : `off, by your choice; ${turnOn}`,
          needsAttention: false,
        } satisfies HookState;
      if (yield* hasCurrentHooks(config, client, hostRoot))
        return {
          client,
          detail: `installed; ${client === 'codex' ? `${CODEX_HOOK_REVIEW}; ` : ''}${remove}`,
          needsAttention: false,
        } satisfies HookState;
      // The automatic step also refreshes old hooks on Windows, but it adds none there.
      const automatic = managed || (yield* canAddHooks(config, client, receipt));
      // A preview finds a file that the automatic step refuses.
      if (automatic) yield* captureConsole(runHooksInstall(config, client, {automatic: true, dryRun: true, hostRoot}));
      return {
        client,
        detail: managed
          ? `outdated; run threadnote repair; ${remove}`
          : `missing; ${automatic ? 'run threadnote repair' : turnOn}`,
        needsAttention: automatic && platform !== 'win32',
      } satisfies HookState;
    }).pipe(
      Effect.catch(error =>
        Effect.succeed(
          receipt === undefined
            ? undefined
            : ({client, detail: errorMessage(error), needsAttention: true} satisfies HookState),
        ),
      ),
    );
    if (state !== undefined) states.push(state);
  }
  return states;
});

/** A problem with hooks is a warning: it never fails doctor or setup. */
export const hooksDoctorCheck = (config: RuntimeConfig) =>
  readHookStates(config).pipe(
    Effect.map((states): DoctorCheck => ({
      detail:
        EffectArray.join(
          EffectArray.map(states, ({client, detail}) => `${client}: ${detail}`),
          ' | ',
        ) || 'no connected agent with hooks',
      name: 'agent hooks',
      status: EffectArray.some(states, state => state.needsAttention) ? 'warn' : 'ok',
    })),
    Effect.catch(error =>
      Effect.succeed<DoctorCheck>({detail: errorMessage(error), name: 'agent hooks', status: 'warn'}),
    ),
  );

/** An automatic update has no visible output, so `update --status` shows the hooks and how to change them. */
export const printHookStates = (config: RuntimeConfig) =>
  readHookStates(config).pipe(
    Effect.flatMap(
      Effect.forEach(({client, detail}) => Console.log(`Agent hooks for ${client}: ${detail}`), {discard: true}),
    ),
    Effect.catch(error => Console.warn(`WARN Agent hooks were not checked: ${errorMessage(error)}`)),
  );

class HookOptionsError extends Schema.TaggedError<HookOptionsError, {readonly brand: unique symbol}>()(
  'HookOptionsError',
  {message: Schema.String},
) {}

/** The public `install-hooks` command. */
export const runHooksCommand = Effect.fn('hooks.command')(function* (
  config: RuntimeConfig,
  agent: AgentClient,
  options: HooksInstallOptions,
) {
  if (agent !== 'claude' && agent !== 'cursor' && (options.project !== undefined || options.target !== undefined))
    return yield* HookOptionsError.make({message: 'Only claude and cursor accept --target and --project.'});
  const remove = options.remove === true;
  const apply = options.apply === true && options.dryRun !== true;
  const changeHooks = Effect.gen(function* () {
    yield* runHooksInstall(config, agent, {...options, setupLockHeld: true});
    if (agent !== 'omp' || !remove) return;
    // The managed hook can be in the recorded omp root, which the current environment does not select.
    const registry = yield* readAgentIntegrationRegistry(config).pipe(Effect.orElseSucceed(() => undefined));
    const hostRoot = registry?.hosts.omp?.mcp.hostRoot;
    const recorded = hostRoot === undefined ? undefined : yield* hookFilePath('omp', hostRoot);
    if (
      recorded !== undefined &&
      recorded !== (yield* hookFilePath('omp')) &&
      (yield* hasManagedHooks('omp', hostRoot))
    )
      yield* runHooksInstall(config, agent, {...options, hostRoot, setupLockHeld: true});
  });
  if (!apply) return yield* changeHooks;
  const isUserFile = options.project === undefined && options.target !== 'cloud';
  const clients = isUserFile ? hookClients(agent) : [];
  yield* withSetupMutationLock(
    config.agentContextHome,
    clients.length === 0
      ? changeHooks
      : Effect.gen(function* () {
          // An invalid file fails the command here, before the hooks change.
          yield* remove ? setHookOptOut(clients, true) : readHookOptOuts;
          yield* changeHooks;
          if (remove)
            yield* Console.log(`Threadnote does not add these hooks again. To turn them on: ${turnOnCommand(agent)}`);
          else yield* setHookOptOut(clients, false);
        }),
  );
});

/** The public `mcp-install` command: install, then apply the hook defaults to a user-scope agent. */
export const runMcpInstallCommand = Effect.fn('hooks.mcpInstallCommand')(function* (
  config: RuntimeConfig,
  agent: AgentClient,
  {hooks, ...options}: McpInstallOptions & {readonly hooks: boolean},
) {
  const dryRun = options.apply !== true;
  if (!hooks && !dryRun) yield* recordHookChoice(config, 'off', agent);
  yield* runVerifiedMcpInstall(config, agent, options);
  const isUserInstall = !options.project && options.scope === 'user';
  if (hooks && !isUserInstall) return;
  yield* applyHookDefaults(config, {agent, choice: hooks ? undefined : 'off', dryRun, reportOptOut: true});
});

/** Uninstall removes each managed hook. A file that Threadnote cannot change does not stop it. */
export const removeManagedHooks = Effect.fn('hooks.removeManaged')(function* (
  config: RuntimeConfig,
  ompHostRoot: string | undefined,
  dryRun: boolean,
) {
  for (const client of HOOK_CLIENTS) {
    const hostRoot = client === 'omp' ? ompHostRoot : undefined;
    const file = yield* hookFilePath(client, hostRoot);
    // After an uninstall there is no `threadnote` command, so the last step is by hand.
    const byHand = client === 'omp' ? 'this file' : 'each hook with `threadnote` in its command';
    const warn = (problem: string) =>
      Console.warn(
        dryRun
          ? `WARN Uninstall would not remove the ${client} hooks in ${file}: ${problem}\nCorrect this, then run: threadnote uninstall`
          : `WARN The ${client} hooks in ${file} were not removed: ${problem}\nTo remove them, delete ${byHand} by hand.`,
      );
    yield* Effect.gen(function* () {
      const content = client === 'omp' ? '' : ((yield* readFileIfExists(file)) ?? '');
      // The hooks in a file that is not a JSON object cannot be found.
      if (EffectString.includes('threadnote')(content) && parseJsonConfigObject(content) === undefined)
        return yield* warn('this file is not a valid JSON object.');
      if (yield* hasManagedHooks(client, hostRoot))
        yield* runHooksInstall(config, client, {apply: !dryRun, dryRun, hostRoot, remove: true, setupLockHeld: true});
    }).pipe(Effect.catch(error => warn(errorMessage(error))));
  }
});
