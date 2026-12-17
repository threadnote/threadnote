import {Effect} from 'effect';
import {SystemInfo} from '@threadnote/platform/system';
import {Argument, Command} from 'effect/cli';
import type {AgentClient, HookRunnerOptions, HooksInstallOptions} from '../types.js';
import type {CursorHookEvent} from '../cursor/hooks.js';
import {boolean, optionalChoice, optionalString} from './cli/flags.js';
import type {CliRuntimeRunner} from './cli_runtime_contract.js';
import {readHookJson, runClaudeSessionStartHook, runSessionStartHook} from '../hooks.js';
import {HOOK_CLAUDE_SESSION_START_FLAG} from '../constants.js';
import {runClaudeStopHook} from '../context_check/claude_stop_hook.js';
import {runCodexStopHook} from '../context_check/codex_stop_hook.js';
import {runCursorStopHook} from '../context_check/cursor_stop_hook.js';
import {runTestRunHook} from '../test_runs/hook.js';

export function makeInstallHooksCommand<E, R>(
  handler: (agent: AgentClient, options: HooksInstallOptions) => Effect.Effect<void, E, R>,
) {
  return Command.make(
    'install-hooks',
    {
      agent: Argument.Literals('agent', ['codex', 'claude', 'cursor', 'copilot', 'omp']).pipe(
        Argument.withDescription('codex, claude, cursor, copilot, or omp'),
      ),
      apply: boolean('apply', 'Actually modify the selected agent config'),
      dryRun: boolean('dry-run', 'Print the planned change without applying it'),
      remove: boolean('remove', 'Remove threadnote-managed hook entries instead of adding them'),
      target: optionalChoice('target', ['desktop', 'cloud'], 'Cursor hook environment (default: desktop)'),
      project: optionalString('project', 'Cursor project repository root; required for hosted Cloud hooks'),
    },
    ({agent, ...options}) => handler(agent, options),
  ).pipe(Command.withDescription('Install deterministic agent lifecycle hooks'));
}

export function makeCursorHookCommand<E, R>(
  handler: (event: CursorHookEvent, options: HookRunnerOptions) => Effect.Effect<void, E, R>,
) {
  return Command.make(
    'cursor-hook',
    {
      event: Argument.Literals('event', ['sessionStart', 'preCompact']),
      dryRun: boolean('dry-run', 'Preview the hook action without storing memory'),
    },
    ({event, ...options}) => handler(event, options),
  ).pipe(Command.withDescription('Run a managed Cursor JSON lifecycle hook'), Command.unlisted);
}

export function makePreCompactHookCommand<E, R>(
  handler: (options: HookRunnerOptions & {readonly sourceAgentClient?: 'omp'}) => Effect.Effect<void, E, R>,
) {
  return Command.make(
    'pre-compact-hook',
    {
      dryRun: boolean('dry-run', 'Print the handoff payload without writing it'),
      sourceAgentClient: optionalChoice('source-agent-client', ['omp'], 'Source host for a state-only snapshot'),
    },
    handler,
  ).pipe(Command.withDescription('Store a handoff snapshot before context compaction'), Command.unlisted);
}

export function makeDiagnosticHookCommand<E, R>(
  name: string,
  description: string,
  handler: (options: {readonly diagnostic?: boolean}) => Effect.Effect<void, E, R>,
) {
  return Command.make(
    name,
    {diagnostic: boolean('diagnostic', 'Print a privacy-safe delivery status to stderr')},
    handler,
  ).pipe(Command.withDescription(description), Command.unlisted);
}

export const makeCodeBriefHookCommand = <E, R>(
  handler: (options: {readonly diagnostic?: boolean}) => Effect.Effect<void, E, R>,
) => makeDiagnosticHookCommand('code-brief-hook', 'Inject current cited memory before a Claude file edit', handler);

export const makeCodexResumeHookCommand = <E, R>(
  handler: (options: {readonly diagnostic?: boolean}) => Effect.Effect<void, E, R>,
) =>
  makeDiagnosticHookCommand(
    'codex-resume-hook',
    'Inject one bounded current continuation before a Codex turn',
    handler,
  );

/**
 * Agents start hooks without a user request, so a repository must not choose a program for them. These settings apply to
 * each Git command of this process and of its children, and they have priority over the repository configuration.
 */
export const hookRuntime =
  (withRuntime: CliRuntimeRunner): CliRuntimeRunner =>
  effect =>
    withRuntime(config =>
      Effect.gen(function* () {
        const system = yield* SystemInfo;
        const first = Number(system.environment().GIT_CONFIG_COUNT ?? 0) || 0;
        for (const [offset, [key, value]] of [
          ['core.fsmonitor', 'false'],
          ['core.hooksPath', '/dev/null'],
        ].entries()) {
          system.setEnvironmentVariable(`GIT_CONFIG_KEY_${first + offset}`, key);
          system.setEnvironmentVariable(`GIT_CONFIG_VALUE_${first + offset}`, value);
        }
        system.setEnvironmentVariable('GIT_CONFIG_COUNT', String(first + 2));
        yield* effect(config);
      }),
    );

/** These hooks run after each shell call or turn, so they write no production log entry. */
export const UNLOGGED = {productionLog: {mode: 'never'}} as const;

/** The PostToolUse Bash observer; it reads the hook payload itself and prints nothing. */
export const makeTestRunHookCommand = (withRuntime: CliRuntimeRunner) =>
  Command.make('test-run-hook', {}, () => withRuntime(config => runTestRunHook(config, readHookJson()))).pipe(
    Command.withDescription('Record a recognized test run after a Bash tool call'),
    Command.unlisted,
  );

/** The stop hook of each host; it reads the hook payload itself and prints at most one hook result. */
export const makePrefinishHookCommand = (withRuntime: CliRuntimeRunner) =>
  Command.make(
    'prefinish-hook',
    {host: optionalChoice('host', ['codex', 'cursor'], 'Host that runs the hook (default: Claude Code)')},
    ({host}) =>
      withRuntime(config => {
        if (host === 'codex') return runCodexStopHook(config, readHookJson());
        if (host === 'cursor') return runCursorStopHook(config, readHookJson());
        return runClaudeStopHook(config, readHookJson());
      }),
  ).pipe(Command.withDescription('Name unchanged code that the changes of this session can affect'), Command.unlisted);

/** SessionStart context; the Claude-installed command adds the flag so only Claude's stdin payload is read. */
export const makeSessionStartHookCommand = (withRuntime: CliRuntimeRunner) =>
  Command.make(
    'session-start-hook',
    {
      dryRun: boolean('dry-run', 'Print the planned native operation without running it'),
      claudePayload: boolean(HOOK_CLAUDE_SESSION_START_FLAG, 'Read the Claude SessionStart payload from stdin'),
    },
    ({claudePayload, ...options}) =>
      withRuntime(config =>
        claudePayload ? runClaudeSessionStartHook(config, options) : runSessionStartHook(config, options),
      ),
  ).pipe(Command.withDescription('Print current repo handoff context at session start'), Command.unlisted);
