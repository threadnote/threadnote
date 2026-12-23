import {Array as EffectArray, Effect, FileSystem, Option, Path, Result} from 'effect';
import * as EffectString from 'effect/String';
import {isJsonObject} from '../utils.js';
import {resolveWorktreeRoot} from '../semantic/worktree_root.js';
import {readCompoundTestRun} from './compound_command.js';
import {recognizeCompoundRun, recognizeTestRun, splitLeadingDirectory} from './recognizer.js';
import {readRunnerSummary} from './runner_summary.js';
import {openShownNotes, recordTestRun, writeTestRunSessionBoundary, type TestRunExitStatus} from './store.js';
import type {RuntimeConfig} from '@threadnote/workspace/config';

/**
 * `threadnote test-run-hook`: a post-tool-use shell observer. It never prints, never blocks and exits 0 on every error.
 * See docs/test-run-capture.md for the host shapes and the exit-status mapping.
 */

const TEST_RUN_HOOK_TIMEOUT = '3 seconds';
const SESSION_BOUNDARY_TIMEOUT = '1 second';
const MAXIMUM_SESSION_ID_LENGTH = 512;
const MAXIMUM_PATH_LENGTH = 4_096;
const CLAUDE_FAILURE_MESSAGE = /^Exit code (\d{1,3})\b/;
/** The text of a failed Claude call after `Exit code N`. */
const CLAUDE_TIMEOUT_MESSAGE = /^\s*Command timed out/;
const CURSOR_FAILURE_MESSAGE = /^Command failed with exit code (\d{1,3})$/;

type JsonRecord = Readonly<Record<string, unknown>>;

interface TestRunHookObservation {
  readonly command: string;
  /** The directory the host reports for the call; resolved only after the command is known. */
  readonly cwd: unknown;
  readonly exitStatus: TestRunExitStatus;
  /** The output of the command, read only for a runner summary and never stored. Empty when the host gives none. */
  readonly text: string;
  /** The host shows that the exit status 0 stands for a nonzero one. */
  readonly hidesFailure: boolean;
  readonly sessionId?: string;
  /** Hosts without a reliable session start write the boundary on capture. */
  readonly marksSessionBoundary: boolean;
}

/** Returns `undefined` unless the payload is a completed foreground shell call with a determined outcome. */
function interpretTestRunHookPayload(payload: unknown): TestRunHookObservation | undefined {
  if (!isJsonObject(payload)) return undefined;
  if (payload.tool_name === 'Bash') return interpretClaudePayload(payload);
  if (payload.tool_name === 'Shell') return interpretCursorPayload(payload);
  if (payload.toolName === 'Shell') return interpretTerminalUiPayload(payload);
  return undefined;
}

function interpretClaudePayload(payload: JsonRecord): TestRunHookObservation | undefined {
  const toolInput = payload.tool_input;
  if (!isJsonObject(toolInput) || typeof toolInput.command !== 'string') return undefined;
  if (toolInput.run_in_background === true) return undefined;
  const exitStatus = claudeExitStatus(payload);
  if (exitStatus === undefined) return undefined;
  return {
    ...observation(toolInput.command, payload.cwd, exitStatus, payload.session_id, false),
    ...claudeOutput(payload),
  };
}

function interpretCursorPayload(payload: JsonRecord): TestRunHookObservation | undefined {
  const toolInput = payload.tool_input;
  if (!isJsonObject(toolInput) || typeof toolInput.command !== 'string') return undefined;
  const exitStatus = cursorExitStatus(payload);
  if (exitStatus === undefined) return undefined;
  const sessionId = boundedText(payload.conversation_id, MAXIMUM_SESSION_ID_LENGTH) ?? payload.session_id;
  const output = cursorOutput(payload);
  return {
    ...observation(toolInput.command, toolInput.cwd, exitStatus, sessionId, true),
    text: isJsonObject(output) && typeof output.output === 'string' ? output.output : '',
  };
}

function interpretTerminalUiPayload(payload: JsonRecord): TestRunHookObservation | undefined {
  const toolInput = payload.toolInput;
  if (!isJsonObject(toolInput) || typeof toolInput.command !== 'string') return undefined;
  const exitStatus = terminalUiExitStatus(payload);
  if (exitStatus === undefined) return undefined;
  return observation(toolInput.command, payload.cwd, exitStatus, payload.sessionId, true);
}

function observation(
  command: string,
  cwd: unknown,
  exitStatus: TestRunExitStatus,
  hostSessionId: unknown,
  marksSessionBoundary: boolean,
): TestRunHookObservation {
  const sessionId = boundedText(hostSessionId, MAXIMUM_SESSION_ID_LENGTH);
  return {
    command,
    cwd,
    exitStatus,
    marksSessionBoundary,
    hidesFailure: false,
    text: '',
    ...(sessionId === undefined ? {} : {sessionId}),
  };
}

function cursorExitStatus(payload: JsonRecord): TestRunExitStatus | undefined {
  switch (payload.hook_event_name) {
    case 'postToolUse':
      // A backgrounded call reports only `shell_id` and `pid`; the `output` text never gives an exit status.
      return exitCodeOf(cursorOutput(payload));
    case 'postToolUseFailure':
      // Timeouts, permission denials and interrupts are not test outcomes.
      if (payload.is_interrupt === true || payload.failure_type !== 'error') return undefined;
      return failureExitStatus(payload.error_message, CURSOR_FAILURE_MESSAGE) ?? 'nonzero';
    default:
      return undefined;
  }
}

function cursorOutput(payload: JsonRecord): unknown {
  const output = payload.tool_output;
  if (typeof output !== 'string') return undefined;
  return Result.getOrUndefined(Result.try((): unknown => JSON.parse(output)));
}

/** The documented Terminal UI payload names no exit field, so only explicit exit codes count. */
function terminalUiExitStatus(payload: JsonRecord): TestRunExitStatus | undefined {
  switch (payload.hookEventName) {
    case 'PostToolUse':
      return exitCodeOf(payload.toolResponse);
    case 'PostToolUseFailure':
      if (payload.isInterrupt === true) return undefined;
      return failureExitStatus(payload.errorMessage, CURSOR_FAILURE_MESSAGE);
    default:
      return undefined;
  }
}

function exitCodeOf(output: unknown): number | undefined {
  if (!isJsonObject(output)) return undefined;
  const exitCode = output.exitCode;
  return typeof exitCode === 'number' && Number.isInteger(exitCode) && exitCode >= 0 ? exitCode : undefined;
}

/** A failure event never counts as a pass, even when its message reports exit code 0. */
function failureExitStatus(message: unknown, format: RegExp): TestRunExitStatus | undefined {
  const match = typeof message === 'string' ? format.exec(message) : null;
  if (match === null) return undefined;
  const exitCode = Number(match[1]);
  return exitCode === 0 ? 'nonzero' : exitCode;
}

function claudeExitStatus(payload: JsonRecord): TestRunExitStatus | undefined {
  switch (payload.hook_event_name) {
    case 'PostToolUseFailure':
      if (payload.is_interrupt === true) return undefined;
      return failureExitStatus(payload.error, CLAUDE_FAILURE_MESSAGE) ?? 'nonzero';
    case 'PostToolUse': {
      const response = payload.tool_response;
      // Codex 0.144 sends the command output as a string: it carries no exit information.
      if (!isJsonObject(response)) return undefined;
      const explicit = response.exit_code ?? response.exitCode;
      if (typeof explicit === 'number' && Number.isInteger(explicit) && explicit >= 0) return explicit;
      if (response.interrupted !== false || typeof response.backgroundTaskId === 'string') return undefined;
      // Claude Code reports a nonzero Bash exit as PostToolUseFailure, so a completed PostToolUse exited 0.
      return typeof response.stdout === 'string' ? 0 : undefined;
    }
    default:
      return undefined;
  }
}

function claudeOutput(payload: JsonRecord): Pick<TestRunHookObservation, 'hidesFailure' | 'text'> {
  if (payload.hook_event_name === 'PostToolUseFailure') {
    const error = typeof payload.error === 'string' ? payload.error : '';
    return {text: EffectString.replace(/^Exit code \d+/u, '')(error), hidesFailure: false};
  }
  const response = isJsonObject(payload.tool_response) ? payload.tool_response : {};
  const {returnCodeInterpretation, stderr, stdout} = response;
  return {
    text: `${typeof stdout === 'string' ? stdout : ''}\n${typeof stderr === 'string' ? stderr : ''}`,
    // Claude reports the nonzero status of a last `grep` without a match as a success with this field.
    hidesFailure: typeof returnCodeInterpretation === 'string' && returnCodeInterpretation !== '',
  };
}

/** Capture one hook payload. Returns whether a record was stored. */
export const captureTestRunFromPayload = Effect.fn('testRuns.capture')(function* (home: string, payload: unknown) {
  const observation = interpretTestRunHookPayload(payload);
  if (observation === undefined) return false;
  const captured = (yield* readPlainRun(observation)) ?? (yield* readCompoundRun(observation));
  if (captured === undefined) return false;
  const {run, worktreeRoot} = captured;
  if (observation.marksSessionBoundary && observation.sessionId !== undefined) {
    yield* writeTestRunSessionBoundary(home, worktreeRoot, observation.sessionId);
  }
  yield* recordTestRun(home, worktreeRoot, observation.sessionId, run);
  return true;
});

/** A command whose exit status is the status of its one test run. */
const readPlainRun = Effect.fn('testRuns.readPlainRun')(function* (observation: TestRunHookObservation) {
  // A leading `cd` names where the runner starts; the host may report the directory before or after the command.
  const leading = splitLeadingDirectory(observation.command);
  const location = yield* resolveTestRunLocation(leading === undefined ? observation.cwd : leading.directory);
  if (location === undefined) return undefined;
  const run = recognizeTestRun(leading?.command ?? observation.command, location.cwd, location.worktreeRoot);
  if (run === undefined) return undefined;
  return {run: {...run, exitStatus: observation.exitStatus}, worktreeRoot: location.worktreeRoot};
});

/** A run inside a larger command. Its own exit status is never known; at most its summary says how it ended. */
const readCompoundRun = Effect.fn('testRuns.readCompoundRun')(function* (observation: TestRunHookObservation) {
  const {exitStatus, hidesFailure, text} = observation;
  // Without an exit code, or after a timeout, the call may have been stopped before the runner started.
  if (typeof exitStatus !== 'number' || CLAUDE_TIMEOUT_MESSAGE.test(text)) return undefined;
  const compound = readCompoundTestRun(observation.command, hidesFailure ? 1 : exitStatus);
  if (compound === undefined) return undefined;
  const locations = yield* Effect.forEach(
    compound.directories.length === 0 ? [observation.cwd] : compound.directories,
    resolveTestRunLocation,
  );
  const location = locations.at(-1);
  if (location === undefined || EffectArray.contains(locations, undefined)) return undefined;
  const run = recognizeCompoundRun(compound.words, location.cwd, location.worktreeRoot);
  if (run === undefined) return undefined;
  const output =
    compound.summary === 'none' || location.cwd !== location.worktreeRoot
      ? undefined
      : readRunnerSummary(run.runner, text, compound.summary === 'any');
  // Only the runner can have printed an attributed summary.
  if (!compound.started && output === undefined) return undefined;
  return {
    run: {...run, exitStatus: 'unknown' as const, ...(output === undefined ? {} : {output})},
    worktreeRoot: location.worktreeRoot,
  };
});

/** Write a session boundary for a hook payload carrying `session_id` and an absolute `cwd`. Never fails. */
export function markTestRunSessionBoundary(home: string, input: {readonly cwd?: string; readonly sessionId?: string}) {
  return writeSessionBoundaryForInput(home, input).pipe(
    Effect.timeoutOrElse({duration: SESSION_BOUNDARY_TIMEOUT, orElse: () => Effect.void}),
    Effect.ignoreCause,
  );
}

const writeSessionBoundaryForInput = Effect.fn('testRuns.markSessionBoundary')(function* (
  home: string,
  input: {readonly cwd?: string; readonly sessionId?: string},
) {
  const session = yield* resolveHookSession(input);
  if (session !== undefined) yield* writeTestRunSessionBoundary(home, session.worktreeRoot, session.sessionId);
});

/**
 * After a compaction or a clear, the main agent does not have the shown notes any more, so the edit hook can show them
 * again. Subagents keep their record. Never fails.
 */
export function forgetShownNotes(home: string, input: {readonly sessionId?: string; readonly source?: string}) {
  const sessionId = boundedHookId(input.sessionId);
  if (sessionId === undefined || (input.source !== 'compact' && input.source !== 'clear')) return Effect.void;
  return openShownNotes(home, {sessionId}, 'read').pipe(
    Effect.flatMap(shown => shown.clear),
    Effect.timeoutOrElse({duration: SESSION_BOUNDARY_TIMEOUT, orElse: () => Effect.void}),
    Effect.ignoreCause,
  );
}

/** The session id and the worktree of a hook payload; `undefined` when one is missing or invalid. */
export const resolveHookSession = Effect.fn('testRuns.resolveHookSession')(function* (input: {
  readonly cwd?: unknown;
  readonly sessionId?: unknown;
}) {
  const sessionId = boundedText(input.sessionId, MAXIMUM_SESSION_ID_LENGTH);
  const location = sessionId === undefined ? undefined : yield* resolveTestRunLocation(input.cwd);
  return sessionId === undefined || location === undefined ? undefined : {...location, sessionId};
});

/** The PostToolUse hook entrypoint: bounded stdin, no stdout, no stderr, exit 0. */
export function runTestRunHook<E, R>(config: RuntimeConfig, readPayload: Effect.Effect<unknown, E, R>) {
  return Effect.gen(function* () {
    const payload = yield* readPayload;
    yield* captureTestRunFromPayload(config.agentContextHome, payload);
  }).pipe(Effect.timeoutOrElse({duration: TEST_RUN_HOOK_TIMEOUT, orElse: () => Effect.void}), Effect.ignoreCause);
}

/** The canonical cwd and its Git worktree root; `undefined` for a non-directory or outside a Git worktree. */
export const resolveTestRunLocation = Effect.fn('testRuns.resolveLocation')(function* (cwd: unknown) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bounded = boundedText(cwd, MAXIMUM_PATH_LENGTH);
  if (bounded === undefined || !path.isAbsolute(bounded)) return undefined;
  const resolved = yield* fs.realPath(bounded).pipe(Effect.option);
  if (Option.isNone(resolved)) return undefined;
  const canonical = resolved.value;
  const info = yield* fs.stat(canonical).pipe(Effect.option);
  if (Option.isNone(info) || info.value.type !== 'Directory') return undefined;
  const worktreeRoot = yield* resolveWorktreeRoot(canonical);
  if (!(yield* fs.exists(path.join(worktreeRoot, '.git')))) return undefined;
  return {cwd: canonical, worktreeRoot};
});

/** A session or agent id, or another short name of a hook payload. */
export const boundedHookId = (value: unknown) => boundedText(value, MAXIMUM_SESSION_ID_LENGTH);

function boundedText(value: unknown, maximum: number): string | undefined {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maximum &&
    !EffectString.includes('\u0000')(value)
    ? value
    : undefined;
}
