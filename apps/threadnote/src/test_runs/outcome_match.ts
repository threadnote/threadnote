import {Array as EffectArray, Effect, Option} from 'effect';
import * as EffectString from 'effect/String';
import {
  MAX_MEMORY_OUTCOME_ATTEMPTED_LENGTH,
  MAX_MEMORY_OUTCOME_COMMAND_LENGTH,
  memoryOutcomeRunSupports,
  validMemoryOutcome,
  type MemoryOutcome,
  type MemoryOutcomeResult,
} from '@threadnote/memory/outcome';
import {redactCommandText, redactSensitiveText} from '@threadnote/platform/scrubber';
import type {McpRequestContext} from '../effect/ai/mcp.js';
import {resolveTestRunLocation} from './hook.js';
import {recognizeTestRun, splitLeadingDirectory, type RecognizedTestRun} from './recognizer.js';
import {
  readRunnerPatterns,
  runnerCollects,
  runnerPatterns,
  targetIncludes,
  type RunnerScope,
} from './runner_patterns.js';
import {listCurrentSessionTestRuns, type TestRunRecord} from './store.js';

/**
 * Decides whether the outcome that an agent reports is verified by a test run captured in its own session. The newest
 * matching run decides: an older passing run never hides a later failure. A missed run is acceptable, a false pass is
 * not, so only an exact host session id can tie a run to the agent.
 */

/** The name that Claude Code sends in `clientInfo` of the MCP `initialize` request. */
const CLAUDE_CODE_CLIENT = 'claude-code';

/**
 * The host session of the agent behind an MCP request. Only Claude Code gives its session id to the stdio MCP process.
 * Another agent that starts from a Claude Code shell inherits the variable, so the client must be Claude Code too.
 */
export function outcomeHostSessionId(
  request: Pick<McpRequestContext, 'clientName' | 'transport'>,
  environment: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (request.transport !== 'stdio' || request.clientName !== CLAUDE_CODE_CLIENT) return undefined;
  const sessionId = EffectString.trim(environment.CLAUDE_CODE_SESSION_ID ?? '');
  return sessionId === '' ? undefined : sessionId;
}

export interface MemoryOutcomeInput {
  readonly attempted: string;
  readonly result: MemoryOutcomeResult;
  /** The test command, as the agent ran it. */
  readonly verification?: string;
}

export interface ResolvedMemoryOutcome {
  readonly outcome: MemoryOutcome;
  /** Why the outcome is stored as reported. */
  readonly reason?: string;
}

/** The argument error of an outcome input, or undefined. Text is bounded before any pattern reads it. */
export function memoryOutcomeInputError(input: MemoryOutcomeInput): string | undefined {
  if (headerText(input.attempted, MAX_MEMORY_OUTCOME_ATTEMPTED_LENGTH) === '')
    return 'outcome.attempted must not be empty.';
  if (input.attempted.length > MAX_MEMORY_OUTCOME_ATTEMPTED_LENGTH)
    return `outcome.attempted must be at most ${MAX_MEMORY_OUTCOME_ATTEMPTED_LENGTH} characters.`;
  if ((input.verification?.length ?? 0) > MAX_MEMORY_OUTCOME_COMMAND_LENGTH)
    return `outcome.verification must be at most ${MAX_MEMORY_OUTCOME_COMMAND_LENGTH} characters.`;
  return undefined;
}

/**
 * Whether a captured run covers the command of an outcome: the same runner, and every target by itself, through a
 * target that includes it, or through a whole-suite run that collects it. A whole-suite command needs a whole-suite
 * run. A run proves only what its runner is known to collect, so an unreadable configuration matches exact targets
 * only.
 */
export function testRunCoversOutcome(
  run: Pick<TestRunRecord, 'runner' | 'targets' | 'wholeSuite'>,
  command: RecognizedTestRun,
  scope: RunnerScope,
): boolean {
  if (run.runner !== command.runner) return false;
  if (command.targets.length === 0) return command.wholeSuite && run.wholeSuite;
  const known = runnerPatterns(scope, run.runner).source !== 'inferred';
  return EffectArray.every(command.targets, target => {
    const collects = known && runnerCollects(run.runner, target, scope);
    return run.wholeSuite
      ? collects
      : EffectArray.some(
          run.targets,
          covered => covered === target || targetIncludes(run.runner, covered, target, collects),
        );
  });
}

/**
 * The outcome to store. `callerCwd` is the local checkout of the agent; it is omitted when this process does not run
 * on the agent's machine. `hostSessionId` comes from `outcomeHostSessionId`. Every failure to read the captures gives a reported outcome, never an error.
 */
export const resolveMemoryOutcome = Effect.fn('testRuns.resolveOutcome')(function* (
  home: string,
  input: MemoryOutcomeInput,
  callerCwd: string | undefined,
  hostSessionId: string | undefined,
) {
  const attempted = headerText(redactSensitiveText(input.attempted), MAX_MEMORY_OUTCOME_ATTEMPTED_LENGTH);
  const original = input.verification ?? '';
  const command = headerText(redactCommandText(original), MAX_MEMORY_OUTCOME_COMMAND_LENGTH);
  const claim: MemoryOutcome = {attempted, result: input.result};
  if (command === '') return {outcome: claim, reason: 'no test command was given'} satisfies ResolvedMemoryOutcome;
  const observed = yield* observeOutcomeRun(home, original, callerCwd, hostSessionId).pipe(
    Effect.catchCause(() => Effect.succeed('the captured test runs could not be read')),
  );
  if (typeof observed !== 'string') {
    const {runner, exitStatus, observedAt} = observed;
    const supported = memoryOutcomeRunSupports(input.result, exitStatus);
    const outcome = validMemoryOutcome({
      ...claim,
      verification: {
        command,
        status: supported ? 'verified' : 'reported',
        run: {runner, exitStatus, observedAt},
      },
    });
    if (outcome !== undefined)
      return {
        outcome,
        ...(supported ? {} : {reason: `the newest matching run ended with exit status ${exitStatus}`}),
      } satisfies ResolvedMemoryOutcome;
  }
  return {
    outcome: {...claim, verification: {command, status: 'reported'}},
    reason: typeof observed === 'string' ? observed : 'the captured test run is not valid',
  } satisfies ResolvedMemoryOutcome;
});

/** The newest matching run of the host session, or why there is none. */
const observeOutcomeRun = Effect.fn('testRuns.observeOutcomeRun')(function* (
  home: string,
  command: string,
  callerCwd: string | undefined,
  hostSessionId: string | undefined,
) {
  if (hostSessionId === undefined)
    return 'this host does not identify the agent session, so no captured run can be tied to it';
  if (callerCwd === undefined) return 'no local callerCwd is available to match a test run';
  const location = yield* resolveTestRunLocation(callerCwd);
  if (location === undefined) return 'callerCwd is not in a Git worktree';
  // The capture credits a leading `cd` to the worktree of its directory, so another worktree holds another session.
  const leading = splitLeadingDirectory(command);
  const start = leading === undefined ? location : yield* resolveTestRunLocation(leading.directory);
  if (start?.worktreeRoot !== location.worktreeRoot) return 'the command runs outside the worktree of callerCwd';
  const recognized = recognizeTestRun(leading?.command ?? command, start.cwd, location.worktreeRoot);
  if (recognized === undefined) return 'the command is not a recognized test run';
  const runs = yield* listCurrentSessionTestRuns(home, location.worktreeRoot, hostSessionId);
  if (runs === undefined)
    return 'this session has no current capture in this worktree: capture may not be installed, or another session was active later';
  const scope = recognized.targets.length === 0 ? {} : (yield* readRunnerPatterns(location.worktreeRoot)).patterns;
  return Option.getOrElse(
    EffectArray.findLast(runs, run => testRunCoversOutcome(run, recognized, scope)),
    () => 'no matching test run was captured in this session',
  );
});

/** One bounded line of text: control characters and line separators become spaces. */
function headerText(text: string, maximum: number): string {
  const line = EffectString.trim(EffectString.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')(text));
  const bounded = line.length <= maximum ? line : `${EffectString.slice(0, maximum - 1)(line)}…`;
  return EffectString.replace(/\p{Cs}/gu, '')(bounded);
}
