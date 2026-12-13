import {Effect, FileSystem, Path} from 'effect';
import * as EffectString from 'effect/String';
import {isJsonObject} from '../utils.js';
import {recognizeTestRun} from './recognizer.js';
import {recordTestRun, writeTestRunSessionBoundary, type TestRunExitStatus} from './store.js';
import type {RuntimeConfig} from '@threadnote/workspace/config';

/**
 * `threadnote test-run-hook`: a PostToolUse / PostToolUseFailure Bash observer. It never prints, never blocks and
 * exits 0 on every error. See docs/test-run-capture.md for the host payloads and the exit-status mapping.
 */

const TEST_RUN_HOOK_TIMEOUT = '3 seconds';
const SESSION_BOUNDARY_TIMEOUT = '1 second';
const MAXIMUM_SESSION_ID_LENGTH = 512;
const MAXIMUM_PATH_LENGTH = 4_096;
const WORKTREE_SEARCH_DEPTH = 64;

export interface TestRunHookObservation {
  readonly command: string;
  readonly cwd: string;
  readonly exitStatus: TestRunExitStatus;
  readonly sessionId?: string;
}

/**
 * Interpret a Claude Code or Codex Bash hook payload. Returns `undefined` when it is not a completed Bash call or the
 * payload cannot determine success or failure.
 */
export function interpretTestRunHookPayload(payload: unknown): TestRunHookObservation | undefined {
  if (!isJsonObject(payload) || payload.tool_name !== 'Bash') return undefined;
  const toolInput = payload.tool_input;
  if (!isJsonObject(toolInput) || typeof toolInput.command !== 'string') return undefined;
  if (toolInput.run_in_background === true) return undefined;
  const cwd = boundedText(payload.cwd, MAXIMUM_PATH_LENGTH);
  if (cwd === undefined) return undefined;
  const exitStatus = exitStatusFromPayload(payload);
  if (exitStatus === undefined) return undefined;
  const sessionId = boundedText(payload.session_id, MAXIMUM_SESSION_ID_LENGTH);
  return {command: toolInput.command, cwd, exitStatus, ...(sessionId === undefined ? {} : {sessionId})};
}

function exitStatusFromPayload(payload: Readonly<Record<string, unknown>>): TestRunExitStatus | undefined {
  switch (payload.hook_event_name) {
    case 'PostToolUseFailure': {
      if (payload.is_interrupt === true) return undefined;
      const match = typeof payload.error === 'string' ? /^Exit code (\d{1,3})\b/.exec(payload.error) : null;
      return match === null ? 'nonzero' : Number(match[1]);
    }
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

/** Capture one hook payload. Never fails; returns whether a record was stored. */
export const captureTestRunFromPayload = Effect.fn('testRuns.capture')(function* (home: string, payload: unknown) {
  const observation = interpretTestRunHookPayload(payload);
  if (observation === undefined) return false;
  const path = yield* Path.Path;
  if (!path.isAbsolute(observation.cwd)) return false;
  const worktreeRoot = yield* findWorktreeRoot(observation.cwd);
  if (worktreeRoot === undefined) return false;
  const run = recognizeTestRun(observation.command, observation.cwd, worktreeRoot);
  if (run === undefined) return false;
  yield* recordTestRun(home, worktreeRoot, observation.sessionId, {...run, exitStatus: observation.exitStatus});
  return true;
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
  const sessionId = boundedText(input.sessionId, MAXIMUM_SESSION_ID_LENGTH);
  const cwd = boundedText(input.cwd, MAXIMUM_PATH_LENGTH);
  if (sessionId === undefined || cwd === undefined) return;
  const path = yield* Path.Path;
  if (!path.isAbsolute(cwd)) return;
  const worktreeRoot = yield* findWorktreeRoot(cwd);
  if (worktreeRoot === undefined) return;
  yield* writeTestRunSessionBoundary(home, worktreeRoot, sessionId);
});

/** The PostToolUse hook entrypoint: bounded stdin, no stdout, no stderr, exit 0. */
export function runTestRunHook<E, R>(config: RuntimeConfig, readPayload: Effect.Effect<unknown, E, R>) {
  return Effect.gen(function* () {
    const payload = yield* readPayload;
    yield* captureTestRunFromPayload(config.agentContextHome, payload);
  }).pipe(Effect.timeoutOrElse({duration: TEST_RUN_HOOK_TIMEOUT, orElse: () => Effect.void}), Effect.ignoreCause);
}

/** The nearest ancestor of `cwd` (inclusive) that contains a `.git` directory or worktree file. */
export const findWorktreeRoot = Effect.fn('testRuns.findWorktreeRoot')(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  let directory = path.resolve(cwd);
  for (let depth = 0; depth < WORKTREE_SEARCH_DEPTH; depth += 1) {
    if (yield* fs.exists(path.join(directory, '.git')).pipe(Effect.orElseSucceed(() => false))) return directory;
    const parent = path.dirname(directory);
    if (parent === directory) return undefined;
    directory = parent;
  }
  return undefined;
});

function boundedText(value: unknown, maximum: number): string | undefined {
  return typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maximum &&
    !EffectString.includes('\u0000')(value)
    ? value
    : undefined;
}
