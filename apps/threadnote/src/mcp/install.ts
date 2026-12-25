import {Array as EffectArray} from 'effect';
import {hasMovedWorkflows} from '../dev_skills/registry.js';
import {realHomePath} from '../setup/lock.js';
import {composeWorkflowSetup, setupWorkflowSelector} from '../setup/workflows.js';
import {Console, Effect, FileSystem, Path, Schema} from 'effect';
import {
  installAgentIntegration,
  installAgentIntegrationInTransaction,
  preflightAgentIntegrationArtifacts,
  migrateLegacyAgentIntegrationsInTransaction,
  readAgentIntegrationRegistry,
  registeredAgentClients,
} from '../agent_integration/index.js';
import {resolveAgentHostPaths} from '../agent_integration/host_paths.js';
import {
  emptyAgentIntegrationRegistry,
  setupCompletionForSuccessfulInstall,
  type AgentIntegrationMcpReceipt,
  withAgentIntegrationLock,
} from '../agent_integration/registry.js';
import {mcpAdapterCommand} from './adapter-command.js';
export {mcpAdapterCommand} from './adapter-command.js';
import {THREADNOTE_MCP_CLIENT_ENV, THREADNOTE_MCP_NAME, THREADNOTE_MCP_SURFACE_ENV} from '../constants.js';
import {runCommandEffect, userShell, type CommandResult} from '@threadnote/platform/command';
import {maybeRunEffect} from '../effect/command-presentation.js';
import {SystemInfo} from '@threadnote/platform/system';
import {relocateManagedOmpHook} from '../omp_hooks.js';
import {MCP_TOOLSET_ENV, resolveAgentInstallToolset, type McpToolset} from './toolset.js';
import {
  codexApplyArguments,
  codexMcpCommands,
  inspectRegisteredCodexMcp,
  reconcileCodexMcpConfiguration,
  reconcileRegisteredCodexMcpInTransaction,
  resolveCodexSetupHome,
} from './codex_broker_rotation.js';
import {activeInstalledVersion} from '../installations.js';
import {RETIRED_ORG_MCP_NAME, isManagedRetiredOrgEntry} from './retired_org_entry.js';
import type {AgentClient, ClaudeMcpScope, DoctorCheck, McpInstallOptions} from '../types.js';
import type {JsonObject} from '@threadnote/platform/json';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {
  ensureDirectory,
  exists,
  findExecutable,
  findWorkingExecutable,
  formatShellCommand,
  isJsonObject,
  parseJsonConfigObject,
  readFileIfExists,
  removePathIfExists,
  shellQuote,
} from '../utils.js';
import {redactSensitiveText} from '@threadnote/platform/scrubber';
import {expandPath, getInvocationCwd} from '@threadnote/platform/paths';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';
import {Option as EffectOption} from 'effect';

export function isPersonalThreadnoteHome(
  agentContextHome: string,
  userHome: string,
  resolvePath: (...parts: string[]) => string,
): boolean {
  return resolvePath(agentContextHome) === resolvePath(userHome, '.threadnote');
}

const isPersonalThreadnoteHomeEffect = Effect.fn('mcp.isPersonalHome')(function* (config: RuntimeConfig) {
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  return isPersonalThreadnoteHome(config.agentContextHome, system.homeDirectory, (...parts) => path.resolve(...parts));
});

export function runMcpInstall(
  config: RuntimeConfig,
  agent: AgentClient,
  options: McpInstallOptions,
  mode: 'setup' | 'repair' = 'setup',
) {
  const install = Effect.gen(function* () {
    const registry = (yield* readAgentIntegrationRegistry(config)) ?? emptyAgentIntegrationRegistry(false);
    const setupCompletion = options.apply ? setupCompletionForSuccessfulInstall(registry, {host: agent}) : undefined;
    yield* runMcpInstallInTransaction(config, agent, options, mode);
    return setupCompletion;
  });
  const operation = options.apply === true ? withAgentIntegrationLock(config, install) : install;
  // Nested setup and core repair already own their home lock; only public installs compose enrollment.
  if (options.setupLockHeld === true) return operation;
  return Effect.gen(function* () {
    const requestedScope = options.project ? 'project' : options.scope;
    const selector = setupWorkflowSelector(agent, requestedScope, options.project ?? options.cwd);
    // A project MCP request must never enroll a personal workflow target merely
    // because that host has no native project-scope workflow discovery.
    const workflowSelector = requestedScope
      ? {
          ...selector,
          scope: requestedScope,
          ...(requestedScope === 'user' ? {} : {cwd: options.project ?? options.cwd}),
        }
      : selector;
    return yield* composeWorkflowSetup(
      config,
      workflowSelector,
      {
        apply: options.apply === true,
        devSkills: options.devSkills,
        noDevSkills: options.noDevSkills,
        key: `mcp:${agent}`,
      },
      () => operation,
    );
  });
}

/**
 * Refuses an applied stdio MCP install whose managed launcher cannot start, for example under a fresh HOME.
 * The launcher must run its help and exit 0; dry runs write no launcher command.
 */
export const verifyMcpLauncherForInstall = Effect.fn('mcp.verifyLauncherForInstall')(function* (
  agent: AgentClient,
  options: McpInstallOptions,
) {
  if (options.apply !== true) return;
  const command = yield* mcpAdapterCommand();
  const launcher = command.at(-1)!;
  const outcome = yield* runCommandEffect(command[0], [...command.slice(1), '--help'], {
    allowFailure: true,
    maxOutputBytes: 64 * 1024,
    timeoutMs: 60_000,
  }).pipe(
    Effect.map(result =>
      result.exitCode === 0 && Effect2.pipe(result.stdout, EffectString.includes('Threadnote MCP stdio server'))
        ? undefined
        : `exit ${result.exitCode}${Effect2.pipe(result.stderr, EffectString.trim) ? `: ${Effect2.pipe(result.stderr, EffectString.trim, EffectString.split('\n'))[0]}` : ''}`,
    ),
    Effect.catch(error =>
      Effect.succeed(error._tag === 'CommandTimedOut' ? 'timed out after 60 s' : 'could not start'),
    ),
    // The spawn can also die (for example ENOEXEC for a file that is not a valid executable).
    Effect.catchDefect(() => Effect.succeed('could not start')),
  );
  if (outcome === undefined) return;
  const fs = yield* FileSystem.FileSystem;
  const exists = yield* fs.exists(launcher).pipe(Effect.orElseSucceed(() => false));
  return yield* McpOperationError.make({
    message:
      `The MCP launcher ${launcher} ${exists ? `did not run (${outcome})` : 'does not exist'}, so the ${agent} MCP server could not start. ` +
      'No agent config was changed. Set THREADNOTE_BIN_DIR to the directory that holds the installed threadnote-mcp-server launcher, ' +
      'or run `threadnote repair` to create the launchers for the active release. Then retry the install.',
  });
});

/** Verify the launcher, then install. */
export const runVerifiedMcpInstall = (config: RuntimeConfig, agent: AgentClient, options: McpInstallOptions) =>
  Effect.andThen(verifyMcpLauncherForInstall(agent, options), runMcpInstall(config, agent, options));

const runMcpInstallInTransaction = Effect.fn('mcp.runInstallInTransaction')(function* (
  config: RuntimeConfig,
  agent: AgentClient,
  options: McpInstallOptions,
  mode: 'setup' | 'repair',
) {
  const name = options.name ?? THREADNOTE_MCP_NAME;
  const apply = options.apply === true;
  // A reinstall keeps the toolset its receipt records; only a new install takes the slim default.
  const toolset = resolveAgentInstallToolset(
    options.toolset,
    (yield* readAgentIntegrationRegistry(config))?.hosts[agent]?.mcp.toolset,
    options.devSkills,
  );
  const personalHome = yield* isPersonalThreadnoteHomeEffect(config);
  const project =
    Effect2.pipe(options.project, effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
    ) || (agent === 'claude' ? undefined : options.cwd);
  if (!personalHome && (agent === 'cursor' || agent === 'copilot' || agent === 'omp') && !project) {
    return yield* McpOperationError.make({
      message:
        agent === 'omp'
          ? 'This THREADNOTE_HOME is not the personal ~/.threadnote home; pass --project to write project .omp/mcp.json instead of rewriting the user omp mcp.json.'
          : agent === 'copilot'
            ? 'This THREADNOTE_HOME is not the personal ~/.threadnote home; pass --project to write project .vscode/mcp.json instead of rewriting the user Copilot mcp.json.'
            : 'This THREADNOTE_HOME is not the personal ~/.threadnote home; pass --project to write project MCP config instead of rewriting ~/.cursor/mcp.json.',
    });
  }
  const scope = agent === 'claude' ? (options.scope ?? 'user') : undefined;
  const cwd = options.cwd ?? (agent === 'claude' && scope !== 'user' ? yield* getInvocationCwd() : undefined);
  const legacyInferredClients =
    apply &&
    personalHome &&
    project === undefined &&
    (scope === undefined || scope === 'user') &&
    (yield* readAgentIntegrationRegistry(config)) === undefined
      ? yield* inferConfiguredMcpClients(config)
      : undefined;

  // Repair writes the agent files before this step, and that write shows the text for a linked instruction file.
  const finish = (receipt: Omit<Parameters<typeof finishAgentIntegrationInstall>[2], 'instructionsShown'>) =>
    finishAgentIntegrationInstall(config, agent, {...receipt, instructionsShown: mode === 'repair'});

  if (agent === 'cursor') {
    yield* runCursorMcpInstall(config, name, {
      apply,
      dryRunApplyCommand: options.dryRunApplyCommand,
      project,
      toolset,
    });
    yield* finish({
      apply,
      cwd: project,
      legacyInferredClients,
      name,
      toolset,
    });
    return;
  }
  if (agent === 'copilot') {
    yield* runCopilotMcpInstall(config, name, {
      apply,
      dryRunApplyCommand: options.dryRunApplyCommand,
      project,
      toolset,
    });
    yield* finish({
      apply,
      cwd: project,
      legacyInferredClients,
      name,
      toolset,
    });
    return;
  }
  if (agent === 'omp') {
    const path = yield* Path.Path;
    const projectDirectory = project === undefined ? undefined : yield* expandPath(project);
    const hostRoot =
      projectDirectory === undefined
        ? (yield* resolveAgentHostPaths('omp', options.hostRoot))!.agentRoot
        : path.join(projectDirectory, '.omp');
    yield* preflightAgentIntegrationArtifacts(config, agent, {
      ...(projectDirectory === undefined ? {} : {cwd: projectDirectory}),
      hostRoot,
      name,
      repair: true,
      toolset,
    });
    yield* runOmpMcpInstall(config, name, {
      apply,
      dryRunApplyCommand: options.dryRunApplyCommand,
      hostRoot,
      project: projectDirectory,
      toolset,
    });
    yield* finish({
      apply,
      cwd: projectDirectory,
      hostRoot,
      legacyInferredClients,
      name,
      toolset,
    });
    return;
  }

  if (agent === 'codex') {
    if (mode === 'repair') {
      const result = yield* reconcileRegisteredCodexMcpInTransaction(config, undefined, {
        dryRun: !apply,
        requireActiveMcpLauncher: true,
      });
      if (result.state === 'deferred') {
        yield* Console.warn(`Codex MCP repair deferred: ${result.reason}.`);
        const receipt = (yield* readAgentIntegrationRegistry(config))?.hosts.codex?.mcp;
        const status = yield* codexConfigurationCheck(config, receipt?.name ?? name, receipt);
        if (status.status === 'warn') yield* Console.warn(status.detail);
      }
      if (!apply && result.state === 'skipped') yield* Console.log(`Codex MCP repair: ${result.reason}.`);
      return;
    }
    const receipt = (yield* readAgentIntegrationRegistry(config))?.hosts.codex?.mcp;
    if (
      receipt?.external ||
      receipt?.transport === 'cli' ||
      (receipt?.artifactProfile !== undefined && receipt.artifactProfile !== 'default')
    ) {
      return yield* McpOperationError.make({
        message:
          'This Threadnote home is registered to a non-local Codex integration. Use a separate THREADNOTE_HOME for local Codex setup.',
      });
    }
    const hostRoot = yield* resolveCodexSetupHome();
    const commands = yield* codexMcpCommands();
    const setupToolset = options.toolset ?? receipt?.toolset ?? toolset;
    if (!apply) {
      const release = yield* activeInstalledVersion();
      const fs = yield* FileSystem.FileSystem;
      const destination = yield* fs.realPath(hostRoot).pipe(Effect.orElseSucceed(() => hostRoot));
      const instruction = options.dryRunApplyCommand
        ? `Run \`${options.dryRunApplyCommand}\` without \`--dry-run\``
        : codexSetupInstruction(name, {path: destination, kind: 'intended'}, options);
      yield* Console.log(`Dry run. ${instruction}.`);
      yield* Console.log(
        `Codex MCP ${name} in ${destination} for release ${release ?? '(no validated active release)'}.`,
      );
      const [launcher, ...args] = commands.command;
      if (launcher)
        yield* Console.log(`Launcher ${formatShellCommand(launcher, args)} with ${MCP_TOOLSET_ENV}=${setupToolset}.`);
      yield* finish({apply, hostRoot: destination, name, toolset: setupToolset});
      return;
    }
    yield* requiredMcpAgentExecutable(agent);
    const result = yield* reconcileCodexMcpConfiguration(hostRoot, {
      ...commands,
      name,
      environment: mcpEnvironmentObject(config, setupToolset, agent),
      mode,
      updateToolset: options.toolset !== undefined,
    });
    if (result.state === 'deferred') {
      return yield* McpOperationError.make({message: `Codex MCP setup deferred: ${result.reason}.`});
    }
    yield* Console.log(
      `${result.state === 'saved' ? 'Configured' : 'Already configured'}: Codex MCP ${name} in ${result.hostRoot}`,
    );
    yield* finish({
      apply,
      hostRoot: result.hostRoot,
      legacyInferredClients,
      name,
      toolset: setupToolset,
    });
    return;
  }

  const agentExecutable = apply ? yield* requiredMcpAgentExecutable(agent) : agent;
  // A repair uses the recorded folder, also when this terminal has another CLAUDE_CONFIG_DIR.
  const claudeRoot =
    mode === 'repair' && options.hostRoot !== undefined && (yield* exists(options.hostRoot))
      ? options.hostRoot
      : yield* claudeFolder(undefined);
  const env = yield* claudeEnvironment(claudeRoot);
  const command = yield* buildClaudeMcpInstallCommand(config, agentExecutable, name, {cwd, scope, toolset});
  const removeCommand = yield* buildMcpRemoveCommand(agent, agentExecutable, name, {cwd, scope});

  if (!apply) {
    yield* Console.log(
      options.dryRunApplyCommand
        ? `Dry run. Run \`${options.dryRunApplyCommand}\` without \`--dry-run\` to modify the selected agent config.`
        : 'Dry run. Re-run with --apply to modify the selected agent config.',
    );
    if (removeCommand.cwd || command.cwd) {
      yield* Console.log(`Command working directory: ${removeCommand.cwd ?? command.cwd}`);
    }
    yield* Console.log(formatShellCommand(removeCommand.executable, removeCommand.args));
    yield* Console.log(formatShellCommand(command.executable, command.args));
    yield* printClaudeMcpSnippet(config, name, {scope, toolset});
    yield* installAgentIntegration(config, agent, {
      cwd,
      dryRun: true,
      name,
      scope,
      toolset,
    });
    return;
  }

  if (
    yield* claudeCliMcpConfigurationMatches(config, agentExecutable, name, {
      cwd,
      env,
      scope,
      toolset,
    })
  ) {
    yield* Console.log(`Already configured: ${agent} MCP ${name}`);
  } else {
    yield* maybeRunEffect(false, removeCommand.executable, removeCommand.args, {
      allowFailure: true,
      cwd: removeCommand.cwd,
      env,
    });
    yield* maybeRunEffect(false, command.executable, command.args, {cwd: command.cwd, env});
  }
  yield* finish({
    apply,
    cwd,
    ...(claudeRoot === undefined ? {} : {hostRoot: claudeRoot}),
    legacyInferredClients,
    name,
    scope,
    toolset,
  });
});

const finishAgentIntegrationInstall = Effect.fn('mcp.finishAgentIntegrationInstall')(function* (
  config: RuntimeConfig,
  agent: AgentClient,
  options: {
    readonly apply: boolean;
    readonly cwd?: string;
    readonly hostRoot?: string;
    readonly instructionsShown: boolean;
    readonly legacyInferredClients?: readonly AgentClient[];
    readonly name: string;
    readonly scope?: ClaudeMcpScope;
    readonly toolset: McpToolset;
  },
) {
  const receipt: AgentIntegrationMcpReceipt = {
    ...(options.cwd === undefined ? {} : {cwd: options.cwd}),
    ...(options.hostRoot === undefined ? {} : {hostRoot: options.hostRoot}),
    name: options.name,
    repair: true,
    ...(options.scope === undefined ? {} : {scope: options.scope}),
    toolset: options.toolset,
  };
  if (!options.apply) {
    yield* installAgentIntegrationInTransaction(config, agent, receipt, true, options.instructionsShown);
    return;
  }
  if (options.legacyInferredClients !== undefined) {
    yield* migrateLegacyAgentIntegrationsInTransaction(config, options.legacyInferredClients, false);
  }
  const instructionsShown = options.instructionsShown || options.legacyInferredClients?.includes(agent) === true;
  yield* installAgentIntegrationInTransaction(config, agent, receipt, false, instructionsShown);
});

class McpOperationError extends Schema.TaggedError<McpOperationError, {readonly brand: unique symbol}>()(
  'McpOperationError',
  {
    cause: Schema.optionalKey(Schema.Defect()),
    message: Schema.String,
  },
) {}

function codexSetupInstruction(
  name: string,
  destination?: {readonly path: string; readonly kind: 'intended' | 'recorded'},
  options?: {readonly toolset?: string; readonly noDevSkills?: boolean},
) {
  const command = formatShellCommand('threadnote', codexApplyArguments(name, options));
  let home = 'the intended Codex home';
  if (destination?.path) {
    const formatted = redactSensitiveText(formatShellCommand(destination.path, []));
    home = formatted === shellQuote(destination.path) ? formatted : `the ${destination.kind} Codex home`;
  }
  // Doctor checks carry this text into issue reports, so it keeps local paths hidden.
  return redactSensitiveText(`Set CODEX_HOME to ${home}, then run \`${command}\``);
}

const codexConfigurationCheck = Effect.fn('mcp.codexConfigurationCheck')(function* (
  config: RuntimeConfig,
  name: string,
  receipt: AgentIntegrationMcpReceipt | undefined,
) {
  return describeCodexMcpConfiguration(name, yield* inspectRegisteredCodexMcp(config, receipt));
});

export function describeCodexMcpConfiguration(
  name: string,
  inspection: Effect.Success<ReturnType<typeof inspectRegisteredCodexMcp>>,
): DoctorCheck {
  let detail: string;
  switch (inspection.state) {
    case 'current':
      detail = `${name} broker configuration is current for release ${inspection.release} in ${inspection.hostRoot}. Live refresh is unverified.`;
      break;
    case 'stale':
      detail = `${name} has a stale release marker in ${inspection.hostRoot}. Run threadnote repair --mcp codex.`;
      break;
    case 'legacy':
      detail = `${name} uses the owned legacy direct server command in ${inspection.hostRoot}. Run threadnote repair --mcp codex.`;
      break;
    case 'other-user':
      detail = `${name} in ${inspection.hostRoot} uses another THREADNOTE_USER than this terminal. To use "${inspection.user}" in Codex, run${userShell(inspection.platform).inShell} \`${userShell(inspection.platform).withVariable('THREADNOTE_USER', inspection.user, 'threadnote repair --mcp codex')}\`.`;
      break;
    case 'no-release':
      detail = `${name} is in ${inspection.hostRoot} and no validated active Threadnote release is available.`;
      break;
    case 'disabled':
      detail = `${name} is disabled in ${inspection.hostRoot}. Enable it in Codex before running repair.`;
      break;
    default: {
      const description = {
        unpinned: 'has no receipt for a physical Codex home',
        redirected: 'has a receipt for a Codex home that was redirected',
        missing: 'is missing from the recorded Codex home',
        ambiguous: 'could not be attributed to Threadnote or edited safely. Review the existing entry first',
        unreadable: 'could not be inspected',
      }[inspection.state];
      const destination =
        inspection.state === 'missing' || inspection.state === 'ambiguous'
          ? {path: inspection.hostRoot, kind: 'recorded' as const}
          : undefined;
      detail = `${name} ${description}. ${codexSetupInstruction(name, destination)}.`;
    }
  }
  return {detail, name: 'codex MCP', status: inspection.state === 'current' ? 'ok' : 'warn'} satisfies DoctorCheck;
}

export const mcpConfigurationChecks = Effect.fn('mcp.configurationChecks')(function* (
  config: RuntimeConfig,
  inferredClients?: readonly AgentClient[],
) {
  const checks: DoctorCheck[] = [];
  const registry = yield* readAgentIntegrationRegistry(config);
  const inferred = registry === undefined ? (inferredClients ?? (yield* inferConfiguredMcpClients(config))) : [];
  const clients = registry === undefined ? inferred : registeredAgentClients(registry);
  const personalHome = yield* isPersonalThreadnoteHomeEffect(config);
  for (const agent of clients) {
    const receipt = registry?.hosts[agent];
    const name = receipt?.mcp.name ?? THREADNOTE_MCP_NAME;
    const repair = receipt?.mcp.repair ?? true;
    if (receipt?.mcp.transport === 'cli') {
      checks.push({
        detail: 'Codex Cloud uses scoped CLI commands and managed skills',
        name: `${agent} CLI integration`,
        status: 'ok',
      });
      continue;
    }
    if (receipt?.mcp.external === true) {
      checks.push({
        detail: `${name} is registered in the Cursor Cloud Dashboard; verify its status from an active Cloud Agent`,
        name: `${agent} MCP`,
        status: 'warn',
      });
      continue;
    }
    if (agent === 'codex') {
      checks.push(yield* codexConfigurationCheck(config, name, receipt?.mcp));
      continue;
    }
    const project = Effect2.pipe(receipt?.mcp.cwd, effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
    );
    // Another Threadnote home owns only project entries; the user entries belong to the personal home.
    if (!personalHome && !project && (agent === 'cursor' || agent === 'copilot' || agent === 'omp')) continue;
    if (agent === 'cursor') {
      checks.push(
        yield* jsonMcpConfigurationCheck(
          'cursor MCP',
          yield* cursorMcpConfigPath(receipt?.mcp.cwd),
          'mcpServers',
          name,
          repair,
        ),
      );
      continue;
    }
    if (agent === 'copilot') {
      checks.push(
        yield* jsonMcpConfigurationCheck(
          'copilot MCP',
          yield* copilotMcpConfigPath(receipt?.mcp.cwd),
          'servers',
          name,
          repair,
        ),
      );
      continue;
    }
    if (agent === 'omp') {
      checks.push(
        yield* jsonMcpConfigurationCheck(
          'omp MCP',
          yield* ompMcpConfigPath(receipt?.mcp.cwd, receipt?.mcp.hostRoot),
          'mcpServers',
          name,
          repair,
          true,
        ),
      );
      continue;
    }
    const executable = yield* findMcpAgentExecutable(agent);
    if (!executable) {
      checks.push({
        detail: `${agent} command unavailable; cannot inspect registered MCP ${name}`,
        name: `${agent} MCP`,
        status: 'warn',
      });
      continue;
    }
    const entry = yield* readClaudeMcpEntry(executable, name, receipt?.mcp);
    const configured = entry !== 'missing' && entry !== 'unanswered';
    const problem =
      entry === 'unanswered'
        ? yield* uncheckedClaudeEntryText(config)
        : configured
          ? (yield* otherClaudeHome(config, entry.output, receipt?.mcp))?.text
          : undefined;
    if (problem !== undefined) {
      checks.push({detail: problem, name: `${agent} MCP`, status: 'warn'});
      continue;
    }
    const current = configured && isBrokerMcpCommandOutput(entry.output);
    checks.push({
      detail: current
        ? `${name} broker configured`
        : configured
          ? repair
            ? `${name} uses the legacy direct server command; repair will migrate it to the session broker`
            : `${name} configuration predates receipts; run threadnote mcp-install ${agent} --apply to manage it`
          : repair
            ? `missing or unreadable; repair will configure ${name}`
            : `missing or unreadable; run threadnote mcp-install ${agent} --apply to manage it`,
      name: `${agent} MCP`,
      status: current ? 'ok' : 'warn',
    });
  }
  return checks;
});

function jsonMcpConfigurationCheck(
  checkName: string,
  configPath: string,
  containerKey: 'mcpServers' | 'servers',
  serverName: string,
  repair: boolean,
  checkDisabled = false,
) {
  return Effect.gen(function* () {
    const raw = yield* readFileIfExists(configPath);
    const problem = jsonMcpConfigProblem(configPath, raw, containerKey);
    if (problem !== undefined)
      return {
        detail: `${problem} Correct this file, then run: threadnote repair`,
        name: checkName,
        status: 'warn' as const,
      };
    const parsed = raw ? parseJsonConfigObject(raw) : undefined;
    const container = parsed?.[containerKey];
    const server = isJsonObject(container) && isJsonObject(container[serverName]) ? container[serverName] : undefined;
    const configured = server !== undefined;
    const disabled = checkDisabled && server !== undefined && ompMcpServerIsDisabled(parsed, serverName, server);
    const current = configured && !disabled && isBrokerMcpServerConfig(server);
    const agent = EffectString.split(' ')(checkName)[0];
    return {
      detail: current
        ? `${serverName} broker configured in ${configPath}`
        : disabled
          ? repair
            ? `${configPath} has ${serverName} disabled; repair will re-enable it`
            : `${configPath} has ${serverName} disabled; run threadnote mcp-install ${agent} --apply to manage it`
          : configured
            ? repair
              ? `${configPath} uses the legacy direct server command; repair will migrate it to the session broker`
              : `${configPath} predates receipts; run threadnote mcp-install ${agent} --apply to manage it`
            : repair
              ? `${configPath} missing entry; run \`threadnote repair\``
              : `${configPath} missing entry; run threadnote mcp-install ${agent} --apply to manage it`,
      name: checkName,
      status: current ? ('ok' as const) : ('warn' as const),
    };
  });
}

export const inferConfiguredMcpClients = Effect.fn('mcp.inferConfiguredClients')(function* (config: RuntimeConfig) {
  const clients: AgentClient[] = [];
  for (const agent of ['codex', 'claude'] as const) {
    const executable = yield* findMcpAgentExecutable(agent);
    if (!executable) continue;
    const result = yield* runCommandEffect(executable, ['mcp', 'get', THREADNOTE_MCP_NAME], {
      allowFailure: true,
      maxOutputBytes: 64 * 1024,
      timeoutMs: 5_000,
    }).pipe(Effect.option);
    if (result._tag === 'Some' && result.value.exitCode === 0) clients.push(agent);
  }
  if (yield* isPersonalThreadnoteHomeEffect(config)) {
    const cursor = yield* readJsonMcpServer(yield* cursorMcpConfigPath(), 'mcpServers', THREADNOTE_MCP_NAME);
    if (cursor !== undefined) clients.push('cursor');
    const copilot = yield* readJsonMcpServer(yield* copilotMcpConfigPath(), 'servers', THREADNOTE_MCP_NAME);
    if (copilot !== undefined) clients.push('copilot');
    const omp = yield* readJsonMcpServer(yield* ompMcpConfigPath(), 'mcpServers', THREADNOTE_MCP_NAME);
    if (omp !== undefined) clients.push('omp');
  }
  return clients;
});

function readJsonMcpServer(configPath: string, containerKey: 'mcpServers' | 'servers', serverName: string) {
  return Effect.gen(function* () {
    const raw = yield* readFileIfExists(configPath);
    const parsed = raw ? parseJsonConfigObject(raw) : undefined;
    const container = parsed?.[containerKey];
    return isJsonObject(container) && isJsonObject(container[serverName]) ? container[serverName] : undefined;
  });
}

function isBrokerMcpCommandOutput(output: string): boolean {
  return /(?:^|[\\/])threadnote-mcp-server(?:\.cmd)?(?:\s|$)/im.test(output);
}

function isBrokerMcpServerConfig(server: JsonObject): boolean {
  const command = server.command;
  const arguments_ = server.args;
  const values = [command, ...(EffectArray.isArray(arguments_) ? arguments_ : [])];
  return EffectArray.some(
    values,
    value =>
      typeof value === 'string' &&
      /(?:^|[\\/])threadnote-mcp-server(?:\.cmd)?$/i.test(Effect2.pipe(value, EffectString.trim)),
  );
}

/**
 * A receipt records the Claude folder only for CLAUDE_CONFIG_DIR. Without a record, the terminal decides. Undefined is
 * the default, the user directory.
 */
const claudeFolder = Effect.fn('mcp.claudeFolder')(function* (receipt: AgentIntegrationMcpReceipt | undefined) {
  if (receipt?.hostRoot !== undefined) return receipt.hostRoot;
  const {CLAUDE_CONFIG_DIR: folder} = (yield* SystemInfo).environment();
  return folder ? yield* expandPath(folder) : undefined;
});

const claudeEnvironment = Effect.fn('mcp.claudeEnvironment')(function* (folder: string | undefined) {
  const {CLAUDE_CONFIG_DIR: _current, ...environment} = (yield* SystemInfo).environment();
  return folder === undefined ? environment : {...environment, CLAUDE_CONFIG_DIR: folder};
});

const claudeCliMcpConfigurationMatches = Effect.fn('mcp.claudeCliConfigurationMatches')(function* (
  config: RuntimeConfig,
  agentExecutable: string,
  name: string,
  options: {
    readonly cwd?: string;
    readonly env: NodeJS.ProcessEnv;
    readonly scope?: ClaudeMcpScope;
    readonly toolset: McpToolset;
  },
) {
  const result = yield* runCommandEffect(agentExecutable, ['mcp', 'get', name], {
    allowFailure: true,
    maxOutputBytes: 64 * 1024,
    timeoutMs: 5_000,
    cwd: options.cwd,
    env: options.env,
  }).pipe(Effect.option);
  if (result._tag === 'None' || result.value.exitCode !== 0) return false;

  const command = yield* mcpAdapterCommand();
  const environment = mcpEnvironmentObject(config, options.toolset, 'claude');
  return claudeMcpConfigurationMatches(result.value.stdout, command, environment, options.scope ?? 'user');
});

const claudeMcpField = (lines: readonly string[], name: string) =>
  EffectArray.findFirst(lines, EffectString.startsWith(`  ${name}:`)).pipe(
    EffectOption.map(line => EffectString.trim(EffectString.slice(name.length + 3)(line))),
    EffectOption.getOrUndefined,
  );

const CLAUDE_SCOPE_LABELS: Readonly<Record<ClaudeMcpScope, string>> = {
  local: 'Local config',
  project: 'Project config',
  user: 'User config',
};

/** Whether Claude Code has the Threadnote server in its user scope. From the home directory no other project is found. */
export const hasUserScopeClaudeMcp = Effect.fn('mcp.hasUserScopeClaude')(
  function* () {
    const executable = yield* findMcpAgentExecutable('claude');
    if (!executable) return false;
    const result = yield* runCommandEffect(executable, ['mcp', 'get', THREADNOTE_MCP_NAME], {
      allowFailure: true,
      cwd: (yield* SystemInfo).homeDirectory,
      maxOutputBytes: 64 * 1024,
      timeoutMs: 5_000,
    });
    const scope = claudeMcpField(EffectString.split(result.stdout, /\r?\n/), 'Scope');
    return result.exitCode === 0 && scope !== undefined && EffectString.startsWith(CLAUDE_SCOPE_LABELS.user)(scope);
  },
  Effect.orElseSucceed(() => false),
);

/** The environment that `claude mcp get` prints. Undefined when it cannot be read. */
function claudeMcpEnvironment(lines: readonly string[]): Readonly<Record<string, string>> | undefined {
  const environmentStart = EffectOption.getOrElse(
    EffectArray.findFirstIndex(lines, line => Effect2.pipe(line, EffectString.trim) === 'Environment:'),
    () => -1,
  );
  if (environmentStart < 0) return undefined;
  const actualEnvironment: Record<string, string> = {};
  for (const line of lines.slice(environmentStart + 1)) {
    if (!Effect2.pipe(line, EffectString.startsWith('    '))) break;
    const entry = Effect2.pipe(line, EffectString.trim);
    const equalsAt = Effect2.pipe(
      entry,
      EffectString.indexOf('='),
      Effect2.Option.getOrElse(() => -1),
    );
    if (equalsAt <= 0) return undefined;
    actualEnvironment[Effect2.pipe(entry, EffectString.slice(0, equalsAt))] = Effect2.pipe(
      entry,
      EffectString.slice(equalsAt + 1),
    );
  }
  return actualEnvironment;
}

/** The entry in Claude. A `claude` that does not answer in time says nothing about its entry. */
const readClaudeMcpEntry = Effect.fn('mcp.readClaudeEntry')(function* (
  executable: string,
  name: string,
  receipt: AgentIntegrationMcpReceipt | undefined,
) {
  const cwd = receipt?.cwd !== undefined && (yield* exists(receipt.cwd)) ? receipt.cwd : undefined;
  // With `allowFailure`, a timeout looks like a missing entry.
  return yield* runCommandEffect(executable, ['mcp', 'get', name], {
    cwd,
    env: yield* claudeEnvironment(yield* claudeFolder(receipt)),
    maxOutputBytes: 64 * 1024,
    timeoutMs: 5_000,
  }).pipe(
    Effect.map(({exitCode, stdout}) => (exitCode === 0 ? {output: stdout} : ('missing' as const))),
    Effect.catchTag(['CommandTimedOut', 'CommandCleanupUnconfirmed'], () => Effect.succeed('unanswered' as const)),
    Effect.orElseSucceed(() => 'missing' as const),
  );
});

const uncheckedClaudeEntryText = Effect.fn('mcp.uncheckedClaudeEntryText')(function* (config: RuntimeConfig) {
  const shell = userShell((yield* SystemInfo).platform);
  return `The entry was not checked, because claude did not answer in time. Run again${shell.inShell}: ${shell.threadnote(config.agentContextHome)} repair`;
});

/**
 * The text for an entry of another Threadnote home, when it is not the current one. Another name of the same folder is
 * the same home. Undefined also when the output does not show the home, or shows the entry of another scope.
 */
const otherClaudeHome = Effect.fn('mcp.otherClaudeHome')(function* (
  config: RuntimeConfig,
  output: string,
  receipt: AgentIntegrationMcpReceipt | undefined,
) {
  const path = yield* Path.Path;
  const lines = EffectString.split(output, /\r?\n/);
  const scope = receipt?.scope ?? 'user';
  const home = claudeMcpEnvironment(lines)?.THREADNOTE_HOME;
  if (
    home === undefined ||
    !path.isAbsolute(home) ||
    !EffectString.startsWith(CLAUDE_SCOPE_LABELS[scope])(claudeMcpField(lines, 'Scope') ?? '') ||
    (yield* realHomePath(home)) === (yield* realHomePath(config.agentContextHome))
  )
    return undefined;
  const shell = userShell((yield* SystemInfo).platform);
  const program = shell.threadnote(config.agentContextHome);
  // `claude mcp get` starts the server of the entry, and that server creates a deleted home again, but not these two.
  const isUsed =
    (yield* exists(path.join(home, 'data'))) || (yield* exists(path.join(home, 'integrations', 'agents.json')));
  if (!isUsed)
    return {
      isUsed,
      text: `Claude uses the Threadnote home ${home}, which does not exist or is empty. Run${shell.inShell}: ${program} repair`,
    };
  const command = EffectArray.join(
    [
      `${program} mcp-install claude --apply`,
      ...(receipt === undefined || receipt.name === THREADNOTE_MCP_NAME ? [] : [`--name ${shell.quote(receipt.name)}`]),
      ...(scope === 'user' ? [] : [`--scope ${scope}`]),
    ],
    ' ',
  );
  return {
    isUsed,
    text:
      `Claude uses another Threadnote home: ${home}. To use this home in Claude, run${shell.inShell}: ${command}` +
      ((yield* hasMovedWorkflows(config))
        ? `\nBefore that, install the development workflows for this home with the command at the end of: ${program} repair`
        : ''),
  };
});

/**
 * Why a repair does not change the entry in Claude: it belongs to another home that is in use, or it is not known.
 * Undefined when the repair can continue, for example after a home was moved.
 */
export const claudeEntryToKeep = Effect.fn('mcp.claudeEntryToKeep')(function* (
  config: RuntimeConfig,
  receipt: AgentIntegrationMcpReceipt,
) {
  const executable = yield* findMcpAgentExecutable('claude');
  if (!executable) return undefined;
  const entry = yield* readClaudeMcpEntry(executable, receipt.name, receipt);
  if (entry === 'unanswered') return yield* uncheckedClaudeEntryText(config);
  if (entry === 'missing') return undefined;
  const other = yield* otherClaudeHome(config, entry.output, receipt);
  return other?.isUsed === true ? other.text : undefined;
});

function claudeMcpConfigurationMatches(
  output: string,
  command: readonly string[],
  environment: JsonObject,
  scope: ClaudeMcpScope,
): boolean {
  const lines = Effect2.pipe(output, EffectString.split(/\r?\n/));
  const field = (name: string) => claudeMcpField(lines, name);
  return (
    field('Type') === 'stdio' &&
    field('Command') === command[0] &&
    field('Args') === EffectArray.join(command.slice(1), ' ') &&
    Effect2.pipe(field('Scope'), effectOptionalString =>
      effectOptionalString == null
        ? undefined
        : Effect2.pipe(effectOptionalString, EffectString.startsWith(CLAUDE_SCOPE_LABELS[scope])),
    ) === true &&
    managedMcpEnvironmentMatches(claudeMcpEnvironment(lines), environment)
  );
}

function stringArrayEquals(value: unknown, expected: readonly string[]): boolean {
  return (
    EffectArray.isArray(value) &&
    value.length === expected.length &&
    EffectArray.every(value, (entry, index) => entry === expected[index])
  );
}

function managedMcpEnvironmentMatches(value: unknown, expected: JsonObject): boolean {
  return (
    isJsonObject(value) &&
    EffectArray.every(EffectRecord.toEntries(expected), ([key, expectedValue]) => value[key] === expectedValue)
  );
}

function jsonMcpConfigurationMatches(
  currentContent: string | undefined,
  containerKey: 'mcpServers' | 'servers',
  name: string,
  expected: JsonObject,
  checkDisabled = false,
): boolean {
  if (currentContent === undefined) return false;
  const parsed = parseJsonConfigObject(currentContent);
  const container = parsed?.[containerKey];
  const actual = isJsonObject(container) && isJsonObject(container[name]) ? container[name] : undefined;
  const expectedArgs = expected.args;
  if (
    actual === undefined ||
    (checkDisabled && ompMcpServerIsDisabled(parsed, name, actual)) ||
    typeof expected.command !== 'string' ||
    !EffectArray.isArray(expectedArgs) ||
    !EffectArray.every(expectedArgs, argument => typeof argument === 'string') ||
    !isJsonObject(expected.env)
  ) {
    return false;
  }
  return (
    actual.command === expected.command &&
    stringArrayEquals(actual.args, expectedArgs) &&
    (expected.type === undefined || actual.type === expected.type) &&
    managedMcpEnvironmentMatches(actual.env, expected.env)
  );
}

function ompMcpServerIsDisabled(config: JsonObject | undefined, name: string, server: JsonObject): boolean {
  if (EffectArray.isArray(config?.disabledServers) && config.disabledServers.includes(name)) return true;
  if (EffectArray.isArray(config?.enabledServers) && config.enabledServers.includes(name)) return false;
  return server.enabled === false;
}

const runCursorMcpInstall = Effect.fn('mcp.runCursorInstall')(function* (
  config: RuntimeConfig,
  name: string,
  options: {
    readonly apply: boolean;
    readonly dryRunApplyCommand?: string;
    readonly project?: string;
    readonly toolset: McpToolset;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const path = yield* cursorMcpConfigPath(options.project);
  const serverConfig = yield* buildCursorMcpServerConfig(config, {
    toolset: options.toolset,
  });
  const currentContent = yield* readFileIfExists(path);
  const current = jsonMcpConfigurationMatches(currentContent, 'mcpServers', name, serverConfig);
  const nextContent = renderCursorMcpConfig(path, currentContent, name, serverConfig);

  if (!options.apply) {
    yield* Console.log(
      options.dryRunApplyCommand
        ? `Dry run. Run \`${options.dryRunApplyCommand}\` without \`--dry-run\` to modify Cursor MCP config.`
        : 'Dry run. Re-run with --apply to modify Cursor MCP config.',
    );
    yield* printCursorMcpSnippet(config, name, {
      project: options.project,
      toolset: options.toolset,
    });
    return;
  }

  if (current || currentContent === nextContent) {
    yield* Console.log(`Already configured: ${path}`);
    return;
  }
  yield* ensureDirectory(pathService.dirname(path), false);
  yield* fs.writeFileString(path, nextContent, {mode: 0o644});
  yield* Console.log(
    currentContent === undefined ? `Wrote Cursor MCP config: ${path}` : `Updated Cursor MCP config: ${path}`,
  );
});

const runCopilotMcpInstall = Effect.fn('mcp.runCopilotInstall')(function* (
  config: RuntimeConfig,
  name: string,
  options: {
    readonly apply: boolean;
    readonly dryRunApplyCommand?: string;
    readonly project?: string;
    readonly toolset: McpToolset;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const path = options.project
    ? pathService.join(pathService.resolve(options.project), '.vscode', 'mcp.json')
    : yield* copilotMcpConfigPath();
  const serverConfig = yield* buildCopilotMcpServerConfig(config, {
    toolset: options.toolset,
  });
  const currentContent = yield* readFileIfExists(path);
  const current = jsonMcpConfigurationMatches(currentContent, 'servers', name, serverConfig);
  const nextContent = renderCopilotMcpConfig(path, currentContent, name, serverConfig);

  if (!options.apply) {
    yield* Console.log(
      options.dryRunApplyCommand
        ? `Dry run. Run \`${options.dryRunApplyCommand}\` without \`--dry-run\` to modify GitHub Copilot MCP config.`
        : 'Dry run. Re-run with --apply to modify GitHub Copilot MCP config.',
    );
    yield* printCopilotMcpSnippet(config, name, {
      project: options.project,
      toolset: options.toolset,
    });
    return;
  }

  if (current || currentContent === nextContent) {
    yield* Console.log(`Already configured: ${path}`);
    return;
  }
  yield* ensureDirectory(pathService.dirname(path), false);
  yield* fs.writeFileString(path, nextContent, {mode: 0o644});
  yield* Console.log(
    currentContent === undefined
      ? `Wrote GitHub Copilot MCP config: ${path}`
      : `Updated GitHub Copilot MCP config: ${path}`,
  );
});

const runOmpMcpInstall = Effect.fn('mcp.runOmpInstall')(function* (
  config: RuntimeConfig,
  name: string,
  options: {
    readonly apply: boolean;
    readonly dryRunApplyCommand?: string;
    readonly hostRoot: string;
    readonly project?: string;
    readonly toolset: McpToolset;
  },
) {
  const fs = yield* FileSystem.FileSystem;
  const pathService = yield* Path.Path;
  const path = yield* ompMcpConfigPath(options.project, options.hostRoot);
  const previous = (yield* readAgentIntegrationRegistry(config))?.hosts.omp?.mcp;
  const previousHostRoot = previous?.hostRoot;
  const sameScope = (options.project === undefined) === (previous?.cwd === undefined);
  if (sameScope && previous?.cwd !== undefined && !pathService.isAbsolute(previous.cwd)) {
    return yield* McpOperationError.make({
      message: 'The previous OMP project receipt has no absolute target; cannot safely relocate it.',
    });
  }
  const relocatingPersonalHost =
    sameScope &&
    options.project === undefined &&
    previousHostRoot !== undefined &&
    previousHostRoot !== options.hostRoot;
  const relocatingMcp =
    sameScope && previous !== undefined && (yield* ompMcpConfigPath(previous.cwd, previousHostRoot)) !== path;
  const serverConfig = yield* buildOmpMcpServerConfig(config, {
    toolset: options.toolset,
  });
  const currentContent = yield* readFileIfExists(path);
  const current = jsonMcpConfigurationMatches(currentContent, 'mcpServers', name, serverConfig, true);
  const nextContent = renderOmpMcpConfig(path, currentContent, name, serverConfig);

  if (relocatingMcp && previous !== undefined) {
    const removed = yield* removeOmpMcpConfig(previous.name, !options.apply, previous.cwd, previousHostRoot);
    if (!removed) {
      return yield* McpOperationError.make({
        message: 'Cannot safely remove the previous OMP MCP configuration; its receipt and artifacts were retained.',
      });
    }
  }

  if (!options.apply) {
    yield* Console.log(
      options.dryRunApplyCommand
        ? `Dry run. Run \`${options.dryRunApplyCommand}\` without \`--dry-run\` to modify the omp MCP config.`
        : 'Dry run. Re-run with --apply to modify the omp MCP config.',
    );
    yield* printOmpMcpSnippet(config, name, {
      hostRoot: options.hostRoot,
      project: options.project,
      toolset: options.toolset,
    });
    if (relocatingPersonalHost) {
      yield* relocateManagedOmpHook(previousHostRoot, options.hostRoot, true);
    }
    return;
  }

  if (current || currentContent === nextContent) {
    yield* Console.log(`Already configured: ${path}`);
  } else {
    yield* ensureDirectory(pathService.dirname(path), false);
    yield* fs.writeFileString(path, nextContent, {mode: 0o644});
    yield* Console.log(
      currentContent === undefined ? `Wrote omp MCP config: ${path}` : `Updated omp MCP config: ${path}`,
    );
  }
  if (relocatingPersonalHost) {
    yield* relocateManagedOmpHook(previousHostRoot, options.hostRoot, false);
  }
});

export const removeMcpConfigs = Effect.fn('mcp.removeConfigs')(function* (
  value: string,
  dryRun: boolean,
  receipts: Readonly<Partial<Record<AgentClient, AgentIntegrationMcpReceipt>>> = {},
) {
  const clients = yield* resolveMcpClients(value, 'remove', receipts);
  if (clients.length === 0) {
    yield* Console.log('Skipping MCP config removal.');
    return [];
  }
  const path = yield* Path.Path;
  const removed: AgentClient[] = [];
  for (const client of clients) {
    const receipt = receipts[client];
    if (receipt?.transport === 'cli') {
      yield* Console.log(`Released ${client} CLI integration.`);
      removed.push(client);
      continue;
    }
    if (receipt?.external === true) {
      yield* Console.log(`Released external ${client} MCP registration without modifying local host configuration.`);
      removed.push(client);
      continue;
    }
    const name = receipt?.name ?? THREADNOTE_MCP_NAME;
    if (client === 'cursor') {
      if (yield* removeCursorMcpConfig(name, dryRun)) removed.push(client);
      continue;
    }
    if (client === 'copilot') {
      if (yield* removeCopilotMcpConfig(name, dryRun)) removed.push(client);
      continue;
    }
    if (client === 'omp') {
      if (yield* removeOmpMcpConfig(name, dryRun, receipt?.cwd, receipt?.hostRoot)) removed.push(client);
      continue;
    }
    const {entry, file} = yield* recordedMcpEntry(client, name, receipt);
    const inProject = client === 'claude' && receipt?.scope !== undefined && receipt.scope !== 'user';
    const missingFolder = yield* firstMissingFolder([inProject ? receipt.cwd : undefined, receipt?.hostRoot]);
    const obstacle =
      missingFolder !== undefined
        ? `The folder ${missingFolder} of the ${client} MCP entry does not exist.`
        : (yield* findExecutable([client])) === undefined
          ? `${client} command not found.`
          : undefined;
    if (obstacle !== undefined) {
      yield* Console.warn(`WARN ${obstacle} Remove the entry ${entry} from ${file} by hand, if it is there.`);
      removed.push(client);
      continue;
    }
    const executable = yield* requiredMcpAgentExecutable(client);
    const command = yield* buildMcpRemoveCommand(client, executable, name, {
      cwd: inProject ? receipt.cwd : undefined,
      scope: receipt?.scope,
    });
    const codexHome = client === 'codex' ? receipt?.hostRoot : undefined;
    if (codexHome) {
      const fs = yield* FileSystem.FileSystem;
      const observedHome = yield* fs.realPath(codexHome).pipe(Effect.orElseSucceed(() => undefined));
      if (!path.isAbsolute(codexHome) || observedHome !== codexHome) {
        yield* Console.warn(
          'Codex MCP removal deferred because the registered Codex home is unavailable or was redirected.',
        );
        continue;
      }
    }
    const context = {
      allowFailure: true,
      cwd: command.cwd,
      env: codexHome
        ? {...(yield* SystemInfo).environment(), CODEX_HOME: codexHome}
        : client === 'claude'
          ? yield* claudeEnvironment(yield* claudeFolder(receipt))
          : undefined,
    };
    const result = yield* maybeRunEffect(dryRun, command.executable, command.args, context);
    if (result === undefined || result.exitCode === 0) {
      removed.push(client);
      continue;
    }
    const remaining = yield* runCommandEffect(executable, ['mcp', 'get', name], {
      ...context,
      maxOutputBytes: 64 * 1024,
      timeoutMs: 30_000,
    }).pipe(Effect.orElseSucceed(() => undefined));
    if (remaining !== undefined && mcpEntryIsAbsent(name, result, remaining, receipt?.scope)) {
      yield* Console.log(`Already absent: ${client} MCP ${name} in ${file}`);
      // A receipt of an earlier version does not record another folder.
      if (receipt?.hostRoot === undefined)
        yield* Console.warn(
          `WARN Threadnote checked only this file. If you installed with another ${client === 'codex' ? 'CODEX_HOME' : 'CLAUDE_CONFIG_DIR'}, ` +
            `remove the entry ${entry} from ${path.basename(file)} in that folder by hand.`,
        );
      removed.push(client);
    }
  }
  return removed;
});

/**
 * True only when the agent program says that it has no such entry. `get` looks in all Claude scopes, so an entry of
 * another scope is not the removed one. Any other answer can mean that the entry is still there.
 */
export function mcpEntryIsAbsent(
  name: string,
  removal: CommandResult,
  remaining: CommandResult,
  scope: ClaudeMcpScope = 'user',
): boolean {
  if (saysNoMcpEntry(name, remaining)) return true;
  const foundScope = claudeMcpField(EffectString.split(remaining.stdout, /\r?\n/), 'Scope');
  return (
    remaining.exitCode === 0 &&
    foundScope !== undefined &&
    !EffectString.startsWith(CLAUDE_SCOPE_LABELS[scope])(foundScope) &&
    saysNoMcpEntry(name, removal)
  );
}

function saysNoMcpEntry(name: string, {exitCode, stderr, stdout}: CommandResult): boolean {
  const answer = /No MCP server (?:named|found with name:?)\s+["']?([\w.-]*\w)/iu.exec(`${stderr}\n${stdout}`);
  return exitCode !== 0 && answer?.[1] === name;
}

/** The first recorded folder that does not exist. A folder that cannot be read is not missing. */
const firstMissingFolder = Effect.fn('mcp.firstMissingFolder')(function* (folders: readonly (string | undefined)[]) {
  for (const folder of folders)
    if (folder !== undefined && !(yield* exists(folder).pipe(Effect.orElseSucceed(() => true)))) return folder;
  return undefined;
});

/** Where the entry is, for the messages to the user. */
const recordedMcpEntry = Effect.fn('mcp.recordedEntry')(function* (
  client: 'claude' | 'codex',
  name: string,
  receipt: AgentIntegrationMcpReceipt | undefined,
) {
  const path = yield* Path.Path;
  if (client === 'codex')
    return {
      entry: `[mcp_servers.${name}] and [mcp_servers.${name}.env]`,
      file: path.join(receipt?.hostRoot ?? (yield* resolveCodexSetupHome()), 'config.toml'),
    };
  const project = receipt?.cwd ?? (yield* getInvocationCwd());
  if (receipt?.scope === 'project') return {entry: `mcpServers.${name}`, file: path.join(project, '.mcp.json')};
  return {
    entry: `mcpServers.${name}${receipt?.scope === 'local' ? ` of project ${project}` : ''}`,
    file: path.join((yield* claudeFolder(receipt)) ?? (yield* SystemInfo).homeDirectory, '.claude.json'),
  };
});

export const removeMcpSnippets = Effect.fn('mcp.removeSnippets')(function* (config: RuntimeConfig, dryRun: boolean) {
  const path = yield* Path.Path;
  yield* removePathIfExists(
    path.join(config.agentContextHome, 'mcp', `${THREADNOTE_MCP_NAME}.codex.toml`),
    'MCP snippet',
    dryRun,
  );
  yield* removePathIfExists(
    path.join(config.agentContextHome, 'mcp', `${THREADNOTE_MCP_NAME}.claude.txt`),
    'MCP snippet',
    dryRun,
  );
  yield* removePathIfExists(
    path.join(config.agentContextHome, 'mcp', `${THREADNOTE_MCP_NAME}.cursor.json`),
    'MCP snippet',
    dryRun,
  );
  yield* removePathIfExists(
    path.join(config.agentContextHome, 'mcp', `${THREADNOTE_MCP_NAME}.copilot.json`),
    'MCP snippet',
    dryRun,
  );
});

const buildClaudeMcpInstallCommand = Effect.fn('mcp.buildClaudeInstallCommand')(function* (
  config: RuntimeConfig,
  agentExecutable: string,
  name: string,
  options: {
    readonly cwd?: string;
    readonly scope?: ClaudeMcpScope;
    readonly toolset: McpToolset;
  },
) {
  const claudeCwd = options.cwd ?? (yield* getInvocationCwd());
  const claudeScope = options.scope ?? 'user';
  const command = yield* mcpAdapterCommand();
  const env = mcpEnvironment(config, options.toolset, 'claude');
  return {
    executable: agentExecutable,
    args: [
      'mcp',
      'add',
      '--scope',
      claudeScope,
      name,
      ...EffectArray.flatMap(env, value => ['--env', value]),
      '--',
      ...command,
    ],
    cwd: claudeCwd,
  };
});

const buildMcpRemoveCommand = Effect.fn('mcp.buildRemoveCommand')(function* (
  agent: AgentClient,
  agentExecutable: string,
  name: string,
  options: {readonly cwd?: string; readonly scope?: ClaudeMcpScope} = {},
) {
  if (agent === 'cursor') {
    return yield* McpOperationError.make({message: 'Cursor MCP config is removed directly from ~/.cursor/mcp.json.'});
  }
  if (agent === 'copilot') {
    return yield* McpOperationError.make({
      message: 'GitHub Copilot MCP config is removed directly from the VS Code user mcp.json file.',
    });
  }
  if (agent === 'omp') {
    return yield* McpOperationError.make({
      message: 'omp MCP config is removed directly from ~/.omp/agent/mcp.json.',
    });
  }
  return agent === 'codex'
    ? {executable: agentExecutable, args: ['mcp', 'remove', name]}
    : {
        executable: agentExecutable,
        args: ['mcp', 'remove', '--scope', options.scope ?? 'user', name],
        cwd: options.cwd ?? (yield* getInvocationCwd()),
      };
});

const findMcpAgentExecutable = Effect.fn('mcp.findAgentExecutable')((agent: 'claude' | 'codex') =>
  findWorkingExecutable([agent]),
);

const requiredMcpAgentExecutable = Effect.fn('mcp.requiredAgentExecutable')(function* (agent: 'claude' | 'codex') {
  const executable = yield* findMcpAgentExecutable(agent);
  if (executable) {
    return executable;
  }
  const discovered = yield* findExecutable([agent]);
  if (discovered) {
    return yield* McpOperationError.make({
      message:
        `${agent} command was found at ${discovered} but is not working. ` +
        `Repair or reinstall ${agent}, then run threadnote mcp-install ${agent} --apply.`,
    });
  }
  return yield* McpOperationError.make({
    message: `${agent} command was not found in PATH. Install ${agent}, then run threadnote mcp-install ${agent} --apply.`,
  });
});

function mcpEnvironment(config: RuntimeConfig, toolset: McpToolset, client: AgentClient): readonly string[] {
  return [
    `THREADNOTE_HOME=${config.agentContextHome}`,
    `THREADNOTE_ACCOUNT=${config.account}`,
    `THREADNOTE_USER=${config.user}`,
    `THREADNOTE_AGENT_ID=${config.agentId}`,
    `${MCP_TOOLSET_ENV}=${toolset}`,
    `${THREADNOTE_MCP_CLIENT_ENV}=${client}`,
    `${THREADNOTE_MCP_SURFACE_ENV}=${legacyMcpSurfaceId(client)}`,
  ];
}

function mcpEnvironmentObject(config: RuntimeConfig, toolset: McpToolset, client: AgentClient): JsonObject {
  return {
    THREADNOTE_ACCOUNT: config.account,
    THREADNOTE_AGENT_ID: config.agentId,
    THREADNOTE_HOME: config.agentContextHome,
    [THREADNOTE_MCP_CLIENT_ENV]: client,
    [THREADNOTE_MCP_SURFACE_ENV]: legacyMcpSurfaceId(client),
    [MCP_TOOLSET_ENV]: toolset,
    THREADNOTE_USER: config.user,
  };
}

function legacyMcpSurfaceId(client: AgentClient): string {
  return {
    claude: 'claude-code',
    codex: 'codex-cli',
    copilot: 'copilot-vscode',
    cursor: 'cursor-desktop',
    omp: 'omp-agent',
  }[client];
}

const buildCursorMcpServerConfig = Effect.fn('mcp.buildCursorServerConfig')(function* (
  config: RuntimeConfig,
  options: {
    readonly toolset: McpToolset;
  },
) {
  const command = yield* mcpAdapterCommand();
  return {
    args: command.slice(1),
    command: command[0],
    env: mcpEnvironmentObject(config, options.toolset, 'cursor'),
  };
});

const buildCopilotMcpServerConfig = Effect.fn('mcp.buildCopilotServerConfig')(function* (
  config: RuntimeConfig,
  options: {
    readonly toolset: McpToolset;
  },
) {
  const command = yield* mcpAdapterCommand();
  return {
    args: command.slice(1),
    command: command[0],
    env: mcpEnvironmentObject(config, options.toolset, 'copilot'),
    type: 'stdio',
  };
});

const buildOmpMcpServerConfig = Effect.fn('mcp.buildOmpServerConfig')(function* (
  config: RuntimeConfig,
  options: {
    readonly toolset: McpToolset;
  },
) {
  const command = yield* mcpAdapterCommand();
  return {
    args: command.slice(1),
    command: command[0],
    env: mcpEnvironmentObject(config, options.toolset, 'omp'),
    instructions: false,
    type: 'stdio',
  };
});

function isEmptyConfigContent(content: string | undefined): boolean {
  return content === undefined || Effect2.pipe(content, EffectString.trim).length === 0;
}

function jsonMcpConfigProblem(
  configPath: string,
  content: string | undefined,
  containerKey?: 'mcpServers' | 'servers',
): string | undefined {
  if (isEmptyConfigContent(content)) return undefined;
  const parsed = parseJsonConfigObject(content ?? '');
  if (parsed === undefined) return `${configPath} is not a valid JSON object.`;
  return containerKey === undefined || parsed[containerKey] === undefined || isJsonObject(parsed[containerKey])
    ? undefined
    : `The ${containerKey} field in ${configPath} is not a JSON object.`;
}

function editableJsonMcpConfig(
  configPath: string,
  content: string | undefined,
  containerKey: 'mcpServers' | 'servers',
): JsonObject {
  const problem = jsonMcpConfigProblem(configPath, content, containerKey);
  if (problem !== undefined) {
    throw McpOperationError.make({message: `${problem} Correct this file. Then run this command again.`});
  }
  return parseJsonConfigObject(content ?? '') ?? {};
}

/** Why Threadnote cannot write the MCP file of this agent, or undefined when it can. Removal needs valid JSON only. */
export const mcpConfigFileProblem = Effect.fn('mcp.configFileProblem')(function* (
  agent: AgentClient,
  project?: string,
  hostRoot?: string,
  purpose: 'edit' | 'remove' = 'edit',
) {
  if (agent === 'codex' || agent === 'claude') return undefined;
  const configPath = yield* agent === 'cursor'
    ? cursorMcpConfigPath(project)
    : agent === 'copilot'
      ? copilotMcpConfigPath(project)
      : ompMcpConfigPath(project, hostRoot);
  return jsonMcpConfigProblem(
    configPath,
    yield* readFileIfExists(configPath),
    purpose === 'remove' ? undefined : agent === 'copilot' ? 'servers' : 'mcpServers',
  );
});

/** Removal also deletes the entry that the retired organization attach wrote. An entry with user changes stays. */
function withoutManagedEntries(servers: Record<string, unknown>, name: string): Record<string, unknown> {
  const next = {...servers};
  delete next[name];
  if (isManagedRetiredOrgEntry(next[RETIRED_ORG_MCP_NAME])) delete next[RETIRED_ORG_MCP_NAME];
  return next;
}

function renderCursorMcpConfig(
  configPath: string,
  currentContent: string | undefined,
  name: string,
  serverConfig: JsonObject,
): string {
  const parsed = editableJsonMcpConfig(configPath, currentContent, 'mcpServers');
  const nextConfig: Record<string, unknown> = {...parsed};
  const mcpServers = isJsonObject(parsed.mcpServers) ? {...parsed.mcpServers} : {};
  mcpServers[name] = serverConfig;
  nextConfig.mcpServers = mcpServers;
  return `${JSON.stringify(nextConfig, null, 2)}\n`;
}

function renderCopilotMcpConfig(
  configPath: string,
  currentContent: string | undefined,
  name: string,
  serverConfig: JsonObject,
): string {
  const parsed = editableJsonMcpConfig(configPath, currentContent, 'servers');
  const nextConfig: Record<string, unknown> = {...parsed};
  const servers = isJsonObject(parsed.servers) ? {...parsed.servers} : {};
  servers[name] = serverConfig;
  nextConfig.servers = servers;
  return `${JSON.stringify(nextConfig, null, 2)}\n`;
}

function renderOmpMcpConfig(
  configPath: string,
  currentContent: string | undefined,
  name: string,
  serverConfig: JsonObject,
): string {
  const parsed = editableJsonMcpConfig(configPath, currentContent, 'mcpServers');
  const nextConfig: Record<string, unknown> = {...parsed};
  const mcpServers = isJsonObject(parsed.mcpServers) ? {...parsed.mcpServers} : {};
  mcpServers[name] = serverConfig;
  nextConfig.mcpServers = mcpServers;
  if (EffectArray.isArray(parsed.disabledServers)) {
    nextConfig.disabledServers = EffectArray.filter(parsed.disabledServers, server => server !== name);
  }
  return `${JSON.stringify(nextConfig, null, 2)}\n`;
}

/** Uninstall can delete the command after this warning, so the text does not tell the user to run it again. */
const brokenFileRemovalWarning = (path: string): string =>
  `WARN ${path} is not a valid JSON object. Correct this file. Then delete the threadnote entry from it, if there is one.`;

const removeCursorMcpConfig = Effect.fn('mcp.removeCursorConfig')(function* (name: string, dryRun: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* cursorMcpConfigPath();
  const currentContent = yield* readFileIfExists(path);
  if (isEmptyConfigContent(currentContent)) {
    yield* Console.log(`Already absent: ${path}`);
    return true;
  }
  const parsed = parseJsonConfigObject(currentContent ?? '');
  if (parsed === undefined) {
    yield* Console.log(brokenFileRemovalWarning(path));
    return false;
  }
  if (!isJsonObject(parsed.mcpServers) || parsed.mcpServers[name] === undefined) {
    yield* Console.log(`No Cursor MCP config found: ${path}`);
    return true;
  }
  const nextConfig: Record<string, unknown> = {...parsed};
  nextConfig.mcpServers = withoutManagedEntries({...parsed.mcpServers}, name);
  const nextContent = `${JSON.stringify(nextConfig, null, 2)}\n`;
  if (dryRun) {
    yield* Console.log(`Would update Cursor MCP config: ${path}`);
    return true;
  }
  yield* fs.writeFileString(path, nextContent, {mode: 0o644});
  yield* Console.log(`Updated Cursor MCP config: ${path}`);
  return true;
});

const removeCopilotMcpConfig = Effect.fn('mcp.removeCopilotConfig')(function* (name: string, dryRun: boolean) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* copilotMcpConfigPath();
  const currentContent = yield* readFileIfExists(path);
  if (isEmptyConfigContent(currentContent)) {
    yield* Console.log(`Already absent: ${path}`);
    return true;
  }
  const parsed = parseJsonConfigObject(currentContent ?? '');
  if (parsed === undefined) {
    yield* Console.log(brokenFileRemovalWarning(path));
    return false;
  }
  if (!isJsonObject(parsed.servers) || parsed.servers[name] === undefined) {
    yield* Console.log(`No GitHub Copilot MCP config found: ${path}`);
    return true;
  }
  const nextConfig: Record<string, unknown> = {...parsed};
  nextConfig.servers = withoutManagedEntries({...parsed.servers}, name);
  const nextContent = `${JSON.stringify(nextConfig, null, 2)}\n`;
  if (dryRun) {
    yield* Console.log(`Would update GitHub Copilot MCP config: ${path}`);
    return true;
  }
  yield* fs.writeFileString(path, nextContent, {mode: 0o644});
  yield* Console.log(`Updated GitHub Copilot MCP config: ${path}`);
  return true;
});

const removeOmpMcpConfig = Effect.fn('mcp.removeOmpConfig')(function* (
  name: string,
  dryRun: boolean,
  project?: string,
  hostRoot?: string,
) {
  return yield* removeOmpMcpConfigAtPath(name, dryRun, yield* ompMcpConfigPath(project, hostRoot));
});

const removeOmpMcpConfigAtPath = Effect.fn('mcp.removeOmpConfigAtPath')(function* (
  name: string,
  dryRun: boolean,
  path: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const currentContent = yield* readFileIfExists(path);
  if (isEmptyConfigContent(currentContent)) {
    yield* Console.log(`Already absent: ${path}`);
    return true;
  }
  const parsed = parseJsonConfigObject(currentContent ?? '');
  if (parsed === undefined) {
    yield* Console.log(brokenFileRemovalWarning(path));
    return false;
  }
  if (!isJsonObject(parsed.mcpServers) || parsed.mcpServers[name] === undefined) {
    yield* Console.log(`No omp MCP config found: ${path}`);
    return true;
  }
  const nextConfig: Record<string, unknown> = {...parsed};
  const mcpServers = {...parsed.mcpServers};
  delete mcpServers[name];
  nextConfig.mcpServers = mcpServers;
  const nextContent = `${JSON.stringify(nextConfig, null, 2)}\n`;
  if (dryRun) {
    yield* Console.log(`Would update omp MCP config: ${path}`);
    return true;
  }
  yield* fs.writeFileString(path, nextContent, {mode: 0o644});
  yield* Console.log(`Updated omp MCP config: ${path}`);
  return true;
});

const printClaudeMcpSnippet = Effect.fn('mcp.printClaudeSnippet')(function* (
  config: RuntimeConfig,
  name: string,
  options: {
    readonly scope?: ClaudeMcpScope;
    readonly toolset: McpToolset;
  },
) {
  const path = yield* Path.Path;
  const snippetPath = path.join(config.agentContextHome, 'mcp', `${name}.claude.txt`);
  const command = yield* buildClaudeMcpInstallCommand(config, 'claude', name, options);
  const snippet = `${formatShellCommand(command.executable, command.args)}\n`;
  yield* Console.log(`\nSnippet (${snippetPath}):\n${snippet}`);
});

const printCursorMcpSnippet = Effect.fn('mcp.printCursorSnippet')(function* (
  config: RuntimeConfig,
  name: string,
  options: {
    readonly project?: string;
    readonly toolset: McpToolset;
  },
) {
  const path = yield* Path.Path;
  const snippetPath = path.join(config.agentContextHome, 'mcp', `${name}.cursor.json`);
  const stdio = yield* buildCursorMcpServerConfig(config, options);
  const snippet = JSON.stringify({mcpServers: {[name]: stdio}}, null, 2);
  const target = yield* cursorMcpConfigPath(options.project);
  yield* Console.log(`\nSnippet (${snippetPath}; merge into ${target}):\n${snippet}`);
});

const printCopilotMcpSnippet = Effect.fn('mcp.printCopilotSnippet')(function* (
  config: RuntimeConfig,
  name: string,
  options: {
    readonly project?: string;
    readonly toolset: McpToolset;
  },
) {
  const path = yield* Path.Path;
  const snippetPath = path.join(config.agentContextHome, 'mcp', `${name}.copilot.json`);
  const stdio = yield* buildCopilotMcpServerConfig(config, options);
  const snippet = JSON.stringify({servers: {[name]: stdio}}, null, 2);
  yield* Console.log(
    `\nSnippet (${snippetPath}; merge into ${yield* copilotMcpConfigPath(options.project)}):\n${snippet}`,
  );
});

const printOmpMcpSnippet = Effect.fn('mcp.printOmpSnippet')(function* (
  config: RuntimeConfig,
  name: string,
  options: {
    readonly hostRoot?: string;
    readonly project?: string;
    readonly toolset: McpToolset;
  },
) {
  const path = yield* Path.Path;
  const snippetPath = path.join(config.agentContextHome, 'mcp', `${name}.omp.json`);
  const stdio = yield* buildOmpMcpServerConfig(config, options);
  const snippet = JSON.stringify({mcpServers: {[name]: stdio}}, null, 2);
  yield* Console.log(
    `\nSnippet (${snippetPath}; merge into ${yield* ompMcpConfigPath(options.project, options.hostRoot)}):\n${snippet}`,
  );
});

const cursorMcpConfigPath = Effect.fn('mcp.cursorConfigPath')(function* (project?: string) {
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- Keep native optional chaining so TypeScript narrows the original project value in this branch.
  if (project?.trim()) {
    const path = yield* Path.Path;
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- This read relies on the optional-chain guard above.
    return path.join(path.resolve(project.trim()), '.cursor', 'mcp.json');
  }
  return yield* expandPath('~/.cursor/mcp.json');
});

const copilotMcpConfigPath = Effect.fn('mcp.copilotConfigPath')(function* (project?: string) {
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- Keep native optional chaining so TypeScript narrows the original project value in this branch.
  if (project?.trim()) {
    const path = yield* Path.Path;
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- This read relies on the optional-chain guard above.
    return path.join(path.resolve(project.trim()), '.vscode', 'mcp.json');
  }
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  const environment = system.environment();
  if (environment.THREADNOTE_COPILOT_MCP_CONFIG) {
    return yield* expandPath(environment.THREADNOTE_COPILOT_MCP_CONFIG);
  }
  if (system.platform === 'darwin') {
    const stablePath = yield* expandPath('~/Library/Application Support/Code/User/mcp.json');
    const insidersPath = yield* expandPath('~/Library/Application Support/Code - Insiders/User/mcp.json');
    return (yield* fs.exists(path.dirname(stablePath))) || !(yield* fs.exists(path.dirname(insidersPath)))
      ? stablePath
      : insidersPath;
  }
  if (system.platform === 'win32') {
    const appData = environment.APPDATA;
    return appData
      ? path.join(appData, 'Code', 'User', 'mcp.json')
      : yield* expandPath('~/AppData/Roaming/Code/User/mcp.json');
  }
  const configHome = environment.XDG_CONFIG_HOME
    ? yield* expandPath(environment.XDG_CONFIG_HOME)
    : yield* expandPath('~/.config');
  return path.join(configHome, 'Code', 'User', 'mcp.json');
});

const ompMcpConfigPath = Effect.fn('mcp.ompConfigPath')(function* (project?: string, hostRoot?: string) {
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- Keep native optional chaining so TypeScript narrows the original project value in this branch.
  if (project?.trim()) {
    const path = yield* Path.Path;
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- This read relies on the optional-chain guard above.
    return path.join(path.resolve(project.trim()), '.omp', 'mcp.json');
  }
  return (yield* resolveAgentHostPaths('omp', hostRoot))!.mcpConfigPath;
});

export function parseAgentClient(value: string): AgentClient {
  if (value === 'codex' || value === 'claude' || value === 'copilot' || value === 'cursor' || value === 'omp') {
    return value;
  }
  throw McpOperationError.make({
    message: `Unsupported agent: ${value}. Expected codex, claude, copilot, cursor, or omp.`,
  });
}

export function parseClaudeMcpScope(value: string): ClaudeMcpScope {
  if (value === 'local' || value === 'project' || value === 'user') {
    return value;
  }
  throw McpOperationError.make({message: `Invalid Claude MCP scope: ${value}. Expected local, project, or user.`});
}

export const resolveMcpClients = Effect.fn('mcp.resolveClients')(function* (
  value: string,
  action: 'remove' | 'repair',
  receipts: Readonly<Partial<Record<AgentClient, AgentIntegrationMcpReceipt>>> = {},
) {
  const normalized = Effect2.pipe(value, EffectString.trim, EffectString.toLowerCase);
  if (normalized === 'none' || normalized === 'false' || normalized === 'off') {
    return [];
  }

  let requested: readonly AgentClient[];
  if (normalized === 'available' || normalized === 'all') {
    requested = ['codex', 'claude', 'cursor', 'copilot', 'omp'];
  } else {
    requested = EffectArray.map(
      EffectArray.filter(
        EffectArray.map(Effect2.pipe(normalized, EffectString.split(',')), part =>
          Effect2.pipe(part, EffectString.trim),
        ),
        Boolean,
      ),
      parseAgentClient,
    );
  }

  const clients: AgentClient[] = [];
  for (const client of requested) {
    // Receipt-owned Codex repair works on the physical configuration directly.
    if (client === 'codex' && action === 'repair' && receipts.codex) {
      if (!clients.includes(client)) clients.push(client);
      continue;
    }
    // An uninstall must release what a receipt records, also when the agent itself is gone.
    if (
      action === 'remove' &&
      receipts[client] !== undefined &&
      (receipts[client].transport === 'cli' ||
        (client !== 'claude' && client !== 'codex') ||
        (yield* findExecutable([client])) === undefined)
    ) {
      if (!clients.includes(client)) clients.push(client);
      continue;
    }
    if (client === 'cursor') {
      if (!(yield* isCursorAvailable())) {
        yield* Console.log(`WARN Cursor config not found; cannot ${action} cursor MCP config.`);
        continue;
      }
      if (!clients.includes(client)) {
        clients.push(client);
      }
      continue;
    }
    if (client === 'copilot') {
      if (!(yield* isCopilotAvailable())) {
        yield* Console.log(`WARN VS Code/Copilot config not found; cannot ${action} copilot MCP config.`);
        continue;
      }
      if (!clients.includes(client)) {
        clients.push(client);
      }
      continue;
    }
    if (client === 'omp') {
      if (!(yield* isOmpAvailable(receipts.omp?.hostRoot))) {
        yield* Console.log(`WARN omp config not found; cannot ${action} omp MCP config.`);
        continue;
      }
      if (!clients.includes(client)) {
        clients.push(client);
      }
      continue;
    }
    if (!(yield* findMcpAgentExecutable(client))) {
      const discovered = yield* findExecutable([client]);
      yield* Console.log(
        discovered
          ? `WARN ${client} command at ${discovered} is not working; cannot ${action} ${client} MCP config. ` +
              `Repair or reinstall ${client}, then run threadnote ${action === 'remove' ? 'uninstall' : `mcp-install ${client} --apply`}.`
          : `WARN ${client} command not found; cannot ${action} ${client} MCP config.`,
      );
      continue;
    }
    if (!clients.includes(client)) {
      clients.push(client);
    }
  }
  return clients;
});

const isCursorAvailable = Effect.fn('mcp.isCursorAvailable')(function* () {
  const system = yield* SystemInfo;
  if (yield* exists(yield* expandPath('~/.cursor'))) {
    return true;
  }
  if (yield* findExecutable(['cursor', 'cursor-agent'])) {
    return true;
  }
  return system.platform === 'darwin' && (yield* exists('/Applications/Cursor.app'));
});

const isCopilotAvailable = Effect.fn('mcp.isCopilotAvailable')(function* () {
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  if (system.environment().THREADNOTE_COPILOT_MCP_CONFIG) {
    return true;
  }
  if (yield* exists(path.dirname(yield* copilotMcpConfigPath()))) {
    return true;
  }
  if (yield* findExecutable(['code', 'code-insiders'])) {
    return true;
  }
  return system.platform === 'darwin' && (yield* exists('/Applications/Visual Studio Code.app'));
});

const isOmpAvailable = Effect.fn('mcp.isOmpAvailable')(function* (hostRoot?: string) {
  const host = (yield* resolveAgentHostPaths('omp', hostRoot))!;
  return (
    (yield* exists(host.agentRoot)) ||
    (yield* exists(yield* expandPath('~/.omp'))) ||
    (yield* findExecutable(['omp'])) !== undefined
  );
});
