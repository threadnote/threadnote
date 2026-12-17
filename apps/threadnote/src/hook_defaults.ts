import {Array as EffectArray, Console, Effect, FileSystem, Path, Predicate, Schema} from 'effect';
import {errorMessage} from '@threadnote/platform/errors';
import {expandPath} from '@threadnote/platform/paths';
import {SystemInfo} from '@threadnote/platform/system';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {resolveAgentHostPaths} from './agent_integration/host_paths.js';
import {
  isUserMcpReceipt,
  readAgentIntegrationRegistry,
  type AgentIntegrationMcpReceipt,
} from './agent_integration/registry.js';
import {hasCurrentCodexHooks, hasManagedCodexHooks} from './codex/hooks.js';
import {CLAUDE_SETTINGS_PATH, CODEX_HOOKS_PATH, CURSOR_HOOKS_PATH, THREADNOTE_MCP_NAME} from './constants.js';
import {hasCurrentCursorHooks, hasManagedCursorHooks} from './cursor/hooks.js';
import {hasCurrentClaudeHooks, hasManagedClaudeHooks, runHooksInstall} from './hooks.js';
import {resolveCodexSetupHome} from './mcp/codex_broker_rotation.js';
import {resolveComposerAttach} from './mcp/composer_attach.js';
import {isPersonalThreadnoteHome, runVerifiedMcpInstall} from './mcp/install.js';
import {hasCurrentOmpHooks, hasManagedOmpHooks} from './omp_hooks.js';
import {withSetupMutationLock} from './setup/lock.js';
import type {AgentClient, DoctorCheck, HooksInstallOptions, McpInstallOptions} from './types.js';

/** The agents with user hooks. Copilot has none. */
export const HOOK_CLIENTS = ['claude', 'codex', 'cursor', 'omp'] as const satisfies readonly AgentClient[];
export type HookClient = (typeof HOOK_CLIENTS)[number];

const isHookClient = (client: AgentClient): client is HookClient =>
  EffectArray.some(HOOK_CLIENTS, candidate => candidate === client);
const includesClient = (names: readonly string[], client: HookClient) =>
  EffectArray.some(names, name => name === client);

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

export const hasCurrentHooks = Effect.fn('hooks.hasCurrent')(function* (client: AgentClient, hostRoot?: string) {
  if (client === 'claude') return yield* hasCurrentClaudeHooks();
  if (client === 'codex') return yield* hasCurrentCodexHooks();
  if (client === 'cursor') return yield* hasCurrentCursorHooks();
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

const hookOptOutPath = Effect.fn('hooks.optOutPath')(function* (config: RuntimeConfig) {
  return (yield* Path.Path).join(config.agentContextHome, 'integrations', 'hooks.json');
});

/** The agents for which the user turned automatic hooks off. An unreadable or invalid file is an error. */
export const readHookOptOuts = Effect.fn('hooks.readOptOuts')(function* (config: RuntimeConfig) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* hookOptOutPath(config);
  if (!(yield* fs.exists(file))) return [];
  const invalid = () => HookOptOutError.make({message: `${file} is not a valid hook settings file.`});
  const content = yield* fs.readFileString(file);
  const parsed = yield* Effect.try({try: (): unknown => JSON.parse(content), catch: invalid});
  if (
    !Predicate.isObject(parsed) ||
    parsed.version !== 1 ||
    !EffectArray.isArray(parsed.optOut) ||
    !EffectArray.every(parsed.optOut, Predicate.isString)
  )
    return yield* invalid();
  return parsed.optOut;
});

export const hooksAreOff = (config: RuntimeConfig, client: string) =>
  readHookOptOuts(config).pipe(Effect.map(names => EffectArray.some(names, name => name === client)));

/** Records a user choice. The caller holds the setup mutation lock. An invalid file is written again. */
const setHookOptOut = Effect.fn('hooks.setOptOut')(function* (
  config: RuntimeConfig,
  clients: readonly HookClient[],
  off: boolean,
) {
  const recorded = yield* readHookOptOuts(config).pipe(Effect.orElseSucceed(() => undefined));
  const others = EffectArray.filter(recorded ?? [], name => !EffectArray.some(clients, client => client === name));
  const optOut = off ? [...others, ...clients] : others;
  if (recorded !== undefined && recorded.length === optOut.length) return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = yield* hookOptOutPath(config);
  const temporary = path.join(path.dirname(file), `.hooks.${(yield* SystemInfo).processId}.tmp`);
  yield* fs.makeDirectory(path.dirname(file), {recursive: true, mode: 0o700});
  yield* fs
    .writeFileString(temporary, `${JSON.stringify({version: 1, optOut}, undefined, 2)}\n`, {mode: 0o600})
    .pipe(
      Effect.andThen(fs.rename(temporary, file)),
      Effect.ensuring(fs.remove(temporary, {force: true}).pipe(Effect.ignore)),
    );
});

export const turnOnCommand = (client: string) => `threadnote install-hooks ${client} --apply`;
const removalCommand = (client: HookClient) => `threadnote install-hooks ${client} --remove --apply`;

interface HookDefaultsOptions {
  /** One agent; without it, each agent with hooks. */
  readonly agent?: AgentClient;
  /** A choice that this command records before the step. */
  readonly choice?: 'off' | 'on';
  readonly dryRun: boolean;
  /** The preview of an installation that would connect `agent`, so a missing receipt does not stop the preview. */
  readonly previewInstall?: boolean;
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
  const {choice, dryRun} = options;
  const clients = EffectArray.filter(HOOK_CLIENTS, client => options.agent === undefined || options.agent === client);
  if (clients.length === 0) return;
  const step = Effect.gen(function* () {
    if (choice !== undefined && !dryRun) yield* setHookOptOut(config, clients, choice === 'off');
    const off = choice === 'off' ? clients : choice === 'on' ? [] : yield* readHookOptOuts(config);
    const registry = yield* readAgentIntegrationRegistry(config);
    for (const client of clients) {
      const receipt = options.previewInstall
        ? {
            hostRoot: client === 'codex' ? yield* resolveCodexSetupHome() : undefined,
            name: THREADNOTE_MCP_NAME,
            repair: true,
          }
        : registry?.hosts[client]?.mcp;
      yield* (
        includesClient(off, client)
          ? choice === 'off'
            ? reportRemainingHooks(client, receipt)
            : Effect.void
          : applyHookDefault(config, client, receipt, dryRun)
      ).pipe(Effect.catch(error => Console.warn(`WARN The ${client} hooks were not changed: ${errorMessage(error)}`)));
    }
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
});

const reportRemainingHooks = Effect.fn('hooks.reportRemaining')(function* (
  client: HookClient,
  receipt: AgentIntegrationMcpReceipt | undefined,
) {
  if (yield* hasManagedHooks(client, client === 'omp' ? receipt?.hostRoot : undefined))
    yield* Console.log(`The existing ${client} hooks stay. To remove them: ${removalCommand(client)}`);
});

const applyHookDefault = Effect.fn('hooks.applyDefault')(function* (
  config: RuntimeConfig,
  client: HookClient,
  receipt: AgentIntegrationMcpReceipt | undefined,
  dryRun: boolean,
) {
  const hostRoot = client === 'omp' ? receipt?.hostRoot : undefined;
  if (yield* hasCurrentHooks(client, hostRoot)) return;
  const managed = yield* hasManagedHooks(client, hostRoot);
  if (!managed && !(yield* canAddHooks(config, client, receipt))) return;
  const changed = yield* runHooksInstall(config, client, {
    apply: !dryRun,
    automatic: true,
    dryRun,
    hostRoot,
    setupLockHeld: true,
  });
  if (!changed) return;
  const action = dryRun ? `Would ${managed ? 'update' : 'add'}` : managed ? 'Updated' : 'Added';
  yield* Console.log(
    `${action} Threadnote hooks for ${client}. To remove them: ${removalCommand(client)}` +
      (client === 'codex' ? '. Codex runs a new or changed hook only after you review it with /hooks.' : ''),
  );
});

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
    !isUserMcpReceipt(receipt) ||
    !isPersonalThreadnoteHome(config.agentContextHome, system.homeDirectory, (...parts) => path.resolve(...parts))
  )
    return false;
  if (client !== 'codex' || receipt.hostRoot === undefined) return true;
  const real = (directory: string) => fs.realPath(directory).pipe(Effect.orElseSucceed(() => path.resolve(directory)));
  return (yield* real(receipt.hostRoot)) === (yield* real(path.dirname(yield* hookFilePath('codex'))));
});

interface HookState {
  readonly client: HookClient;
  readonly detail: string;
  /** The automatic step should have kept these hooks current, but they are not. */
  readonly needsAttention: boolean;
  readonly state: 'installed' | 'missing' | 'off' | 'outdated' | 'refused';
}

/** The live hook state of each connected agent, and of each other agent that has managed hooks. It writes nothing. */
export const readHookStates = Effect.fn('hooks.readStates')(function* (config: RuntimeConfig) {
  const off = yield* readHookOptOuts(config);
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
          state: 'off',
        } satisfies HookState;
      if (yield* hasCurrentHooks(client, hostRoot))
        return {client, detail: `installed; ${remove}`, needsAttention: false, state: 'installed'} satisfies HookState;
      const automatic = managed ? platform !== 'win32' : yield* canAddHooks(config, client, receipt);
      // A preview finds a file that the automatic step refuses.
      if (automatic) yield* runHooksInstall(config, client, {automatic: true, dryRun: true, hostRoot});
      const state = managed ? ('outdated' as const) : ('missing' as const);
      return {
        client,
        detail: automatic ? `${state}; run threadnote repair` : `${state}; ${turnOn}`,
        needsAttention: automatic,
        state,
      } satisfies HookState;
    }).pipe(
      Effect.catch(error =>
        Effect.succeed(
          receipt === undefined
            ? undefined
            : ({client, detail: errorMessage(error), needsAttention: true, state: 'refused'} satisfies HookState),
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

/** An automatic update has no visible output, so `update --status` names the installed hooks. */
export const printInstalledHooks = (config: RuntimeConfig) =>
  readHookStates(config).pipe(
    Effect.flatMap(
      Effect.forEach(
        ({client, detail, state}) =>
          state === 'installed' ? Console.log(`Agent hooks for ${client}: ${detail}`) : Effect.void,
        {discard: true},
      ),
    ),
    Effect.catch(error => Console.warn(`WARN Agent hooks were not checked: ${errorMessage(error)}`)),
  );

/** The public `install-hooks` command. Only this command records or clears the opt-out of one agent. */
export const runHooksCommand = Effect.fn('hooks.command')(function* (
  config: RuntimeConfig,
  agent: AgentClient,
  options: HooksInstallOptions,
) {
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
  // `--project` selects another file only for Cursor. The other agents always use the user file.
  const isUserFile = agent !== 'cursor' || (options.project === undefined && options.target !== 'cloud');
  yield* withSetupMutationLock(
    config.agentContextHome,
    !isHookClient(agent) || !isUserFile
      ? changeHooks
      : Effect.gen(function* () {
          if (remove) yield* setHookOptOut(config, [agent], true);
          yield* changeHooks;
          if (remove)
            yield* Console.log(`Threadnote does not add these hooks again. To turn them on: ${turnOnCommand(agent)}`);
          else yield* setHookOptOut(config, [agent], false);
        }),
  );
});

/** The public `mcp-install` command: install, then apply the hook defaults to a user-scope agent. */
export const runMcpInstallCommand = Effect.fn('hooks.mcpInstallCommand')(function* (
  config: RuntimeConfig,
  agent: AgentClient,
  {hooks, ...options}: McpInstallOptions & {readonly hooks: boolean},
) {
  yield* runVerifiedMcpInstall(config, agent, options);
  const isUserInstall = !options.project && options.scope === 'user' && resolveComposerAttach(options) === undefined;
  if (hooks && !isUserInstall) return;
  yield* applyHookDefaults(config, {
    agent,
    choice: hooks ? undefined : 'off',
    dryRun: options.apply !== true,
    previewInstall: isUserInstall && options.apply !== true,
    reportOptOut: true,
  });
});

/** Uninstall removes each managed hook. A file that Threadnote refuses to change does not stop it. */
export const removeManagedHooks = Effect.fn('hooks.removeManaged')(function* (
  config: RuntimeConfig,
  ompHostRoot: string | undefined,
  dryRun: boolean,
) {
  for (const client of HOOK_CLIENTS) {
    const hostRoot = client === 'omp' ? ompHostRoot : undefined;
    yield* Effect.gen(function* () {
      if (yield* hasManagedHooks(client, hostRoot))
        yield* runHooksInstall(config, client, {apply: !dryRun, dryRun, hostRoot, remove: true, setupLockHeld: true});
    }).pipe(
      Effect.catch(error =>
        Effect.gen(function* () {
          const file = yield* hookFilePath(client, hostRoot);
          yield* Console.warn(`WARN The ${client} hooks in ${file} were not removed: ${errorMessage(error)}`);
        }),
      ),
    );
  }
});
