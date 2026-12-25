import {Console, Effect, type Stdio} from 'effect';
import {protectHookGit} from '../hook_git.js';
import {Argument, Command} from 'effect/cli';
import type {AgentClient, HookRunnerOptions, HooksInstallOptions} from '../types.js';
import {boolean, optionalChoice, optionalString} from './cli/flags.js';
import type {CliRuntimeRunner} from './cli_runtime_contract.js';
import {discardHookStdin} from '../hook_payload.js';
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
      target: optionalChoice(
        'target',
        ['desktop', 'cloud'],
        'Claude Code or Cursor hook environment (default: desktop)',
      ),
      project: optionalString('project', 'Repository root for the hooks of a project; required for cloud hooks'),
    },
    ({agent, ...options}) => handler(agent, options),
  ).pipe(Command.withDescription('Add or remove the Threadnote hooks of one agent'));
}

export function makeCursorHookCommand<E, R>(handler: (options: HookRunnerOptions) => Effect.Effect<void, E, R>) {
  return Command.make(
    'cursor-hook',
    {
      event: Argument.Literals('event', ['sessionStart', 'preCompact']),
      dryRun: boolean('dry-run', 'Preview the session recall without running it'),
    },
    // Committed project files can still call preCompact. Cursor expects a JSON response.
    ({event, ...options}): Effect.Effect<void, E, R | Stdio.Stdio> =>
      event === 'preCompact' ? Effect.andThen(discardHookStdin, Console.log('{}')) : handler(options),
  ).pipe(Command.withDescription('Run a managed Cursor JSON lifecycle hook'), Command.unlisted);
}

/** Settings from earlier versions can still call this command, so it accepts the same flags and does nothing. */
export const preCompactHookCommand = Command.make(
  'pre-compact-hook',
  {
    dryRun: boolean('dry-run', 'Accepted for compatibility'),
    sourceAgentClient: optionalChoice('source-agent-client', ['omp'], 'Accepted for compatibility'),
  },
  () => discardHookStdin,
).pipe(Command.withDescription('Do nothing; kept for the settings of earlier versions'), Command.unlisted);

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
) =>
  makeDiagnosticHookCommand(
    'code-brief-hook',
    'Inject current cited memory when an agent call first names a file',
    handler,
  );

export const makeCodexResumeHookCommand = <E, R>(
  handler: (options: {readonly diagnostic?: boolean}) => Effect.Effect<void, E, R>,
) =>
  makeDiagnosticHookCommand(
    'codex-resume-hook',
    'Inject one bounded current continuation before a Codex turn',
    handler,
  );

/** The runtime of each hook: no Git command of the hook starts a program that the repository chooses. */
export const hookRuntime =
  (withRuntime: CliRuntimeRunner): CliRuntimeRunner =>
  effect =>
    withRuntime(config => Effect.andThen(protectHookGit, effect(config)));

/** These hooks do nothing, or run for each read, edit, shell call or turn, so they write no production log entry. */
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
        claudePayload
          ? runClaudeSessionStartHook(config, options)
          : Effect.all([runSessionStartHook(config, options), discardHookStdin], {concurrency: 2, discard: true}),
      ),
  ).pipe(Command.withDescription('Print a short list of stored project memories at session start'), Command.unlisted);
