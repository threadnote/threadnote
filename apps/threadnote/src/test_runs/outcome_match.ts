import {Array as EffectArray, Effect, FileSystem, Option, Path} from 'effect';
import * as EffectString from 'effect/String';
import {
  MAX_MEMORY_OUTCOME_ATTEMPTED_LENGTH,
  MAX_MEMORY_OUTCOME_COMMAND_LENGTH,
  memoryOutcomeRunSupports,
  validMemoryOutcome,
  type MemoryOutcome,
  type MemoryOutcomeResult,
} from '@threadnote/memory/outcome';
import {redactSensitiveText} from '@threadnote/platform/scrubber';
import type {McpRequestContext} from '../effect/ai/mcp.js';
import {resolveTestRunLocation} from './hook.js';
import {recognizeTestRun, splitLeadingDirectory, type RecognizedTestRun} from './recognizer.js';
import {listCurrentSessionTestRuns, type TestRunExitStatus, type TestRunRecord} from './store.js';

/**
 * Decides whether the outcome that an agent reports is verified by a test run captured in its own session. Only the same
 * test command is proof: what another command ran is never guessed. A missed run is acceptable, a false pass is not.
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

interface DecidableRun extends TestRunRecord {
  readonly exitStatus: Exclude<TestRunExitStatus, 'unknown'>;
}

/** A run with an unknown exit status says nothing, except that its output can report a failure. */
const decidableRun = (run: TestRunRecord): readonly DecidableRun[] =>
  run.exitStatus !== 'unknown'
    ? [{...run, exitStatus: run.exitStatus}]
    : run.output === 'failed'
      ? [{...run, exitStatus: 'nonzero'}]
      : [];

/**
 * The captured run that decides an outcome, from runs in oldest-first order, and whether it verifies the claim.
 *
 * - `proof`: an exact run of the same runner, targets and whole-suite state as an exact command.
 * - Candidate: another run of the runner that may have run some of the same tests. It proves nothing, but a newer one
 *   that contradicts the claim decides against it. One that does not contradict the claim is passed over.
 */
function decideOutcomeRun(
  runs: readonly DecidableRun[],
  command: RecognizedTestRun,
  result: MemoryOutcomeResult,
): {readonly run: DecidableRun; readonly verified: boolean; readonly contradicts: boolean} | undefined {
  let newest: DecidableRun | undefined;
  for (const run of EffectArray.reverse(runs)) {
    if (!mayOverlap(run, command)) continue;
    const contradicts = !memoryOutcomeRunSupports(result, run.exitStatus);
    const proof = isSameCommand(run, command);
    if (proof || contradicts) return {run, verified: proof && !contradicts, contradicts};
    newest ??= run;
  }
  return newest === undefined ? undefined : {run: newest, verified: false, contradicts: false};
}

const isSameCommand = (run: TestRunRecord, command: RecognizedTestRun) =>
  !run.inexact &&
  command.inexact !== true &&
  run.wholeSuite === command.wholeSuite &&
  run.targets.length === command.targets.length &&
  EffectArray.every(run.targets, target => EffectArray.contains(command.targets, target));

/** It errs towards true: an inexact run can hide a target, and the text of one target can select another. */
const mayOverlap = (run: TestRunRecord, command: RecognizedTestRun) =>
  run.runner === command.runner &&
  (run.inexact ||
    run.targets.length === 0 ||
    command.targets.length === 0 ||
    EffectArray.some(run.targets, left =>
      EffectArray.some(command.targets, right => {
        const [first, second] = [targetScope(left), targetScope(right)];
        return EffectString.includes(first)(second) || EffectString.includes(second)(first);
      }),
    ));

/** The fixed start of a target: without a Go or Bazel wildcard and before a glob or regular-expression character. */
const targetScope = (target: string) =>
  EffectString.toLowerCase(
    EffectString.split(/.?[*?{]|[[+]/u)(EffectString.replace(/(?:\/?\.\.\.|:(?:all|all-targets|\*))$/u, '')(target))[0],
  );

/**
 * The outcome to store. `callerCwd` is the local checkout of the agent; it is omitted when this process does not run
 * on the agent's machine. `hostSessionId` comes from `outcomeHostSessionId`. Every failure to read the checkout or the
 * captures gives a reported outcome, never an error. No text of the command reaches the outcome or the reason.
 */
export const resolveMemoryOutcome = Effect.fn('testRuns.resolveOutcome')(function* (
  home: string,
  input: MemoryOutcomeInput,
  callerCwd: string | undefined,
  hostSessionId: string | undefined,
) {
  const attempted = headerText(redactSensitiveText(input.attempted), MAX_MEMORY_OUTCOME_ATTEMPTED_LENGTH);
  const claim: MemoryOutcome = {attempted, result: input.result};
  const original = input.verification ?? '';
  if (EffectString.trim(original) === '')
    return {outcome: claim, reason: 'no test command was given'} satisfies ResolvedMemoryOutcome;
  const command = yield* readOutcomeCommand(original, callerCwd).pipe(
    Effect.catchCause(() => Effect.succeed('the checkout could not be read, so the command is not stored')),
  );
  if (typeof command === 'string') return {outcome: claim, reason: command} satisfies ResolvedMemoryOutcome;
  const observed = yield* observeOutcomeRun(home, command, input.result, hostSessionId).pipe(
    Effect.catchCause(() => Effect.succeed('the captured test runs could not be read')),
  );
  if (typeof observed !== 'string') {
    const {contradicts, verified} = observed;
    const {runner, exitStatus, observedAt} = observed.run;
    const outcome = validMemoryOutcome({
      ...claim,
      verification: {
        command: command.text,
        status: verified ? 'verified' : 'reported',
        run: {runner, exitStatus, observedAt},
      },
    });
    if (outcome !== undefined)
      return {
        outcome,
        ...(verified
          ? {}
          : {
              reason: contradicts
                ? `the newest related run ended with exit status ${exitStatus}`
                : command.run.inexact === true
                  ? 'this command has a part that a captured run cannot show, such as an option or an assignment: run and claim the plain test command, for example `npx vitest run <file>`'
                  : 'the newest related run does not prove exactly this command: claim the same test command that you ran',
            }),
      } satisfies ResolvedMemoryOutcome;
  }
  return {
    outcome: {...claim, verification: {command: command.text, status: 'reported'}},
    reason: typeof observed === 'string' ? observed : 'the captured test run is not valid',
  } satisfies ResolvedMemoryOutcome;
});

interface OutcomeCommand {
  readonly run: RecognizedTestRun;
  /** The command to store, built only from the recognized run. */
  readonly text: string;
  readonly worktreeRoot: string;
}

/** The recognized command in the worktree of `callerCwd`, or why there is none. */
const readOutcomeCommand = Effect.fn('testRuns.readOutcomeCommand')(function* (
  command: string,
  callerCwd: string | undefined,
) {
  if (callerCwd === undefined) return 'no local callerCwd is available, so the command is not stored';
  const location = yield* resolveTestRunLocation(callerCwd);
  if (location === undefined) return 'callerCwd is not in a Git worktree, so the command is not stored';
  // The capture credits a leading `cd` to the worktree of its directory, so another worktree holds another session.
  const leading = splitLeadingDirectory(command);
  const start = leading === undefined ? location : yield* resolveTestRunLocation(leading.directory);
  if (start?.worktreeRoot !== location.worktreeRoot)
    return 'the command runs outside the worktree of callerCwd, so it is not stored';
  const run = recognizeTestRun(leading?.command ?? command, start.cwd, location.worktreeRoot);
  if (run === undefined) return 'the command is not a recognized test run, so it is not stored';
  const existing = yield* Effect.filter(run.targets, target => targetExists(run.runner, target, location.worktreeRoot));
  return {
    run,
    text: outcomeCommandText(run, existing),
    worktreeRoot: location.worktreeRoot,
  } satisfies OutcomeCommand;
});

const ARGUMENTS_OMITTED = ' [arguments omitted]';
const PYTEST_NODE_NAMES = /^(?:::[A-Za-z_][A-Za-z0-9_]*)+$/u;
const BAZEL_TARGET_NAME = /^:[A-Za-z_][A-Za-z0-9_]*$/u;

/**
 * The runner name and the targets whose path exists in the worktree, so no option, assignment, URL or word that names no
 * file is stored. The name part of a pytest node or a Bazel label is not compared with the disk: it is kept when it is a
 * plain identifier. The marker keeps a shortened command from looking like a complete one.
 */
function outcomeCommandText(run: RecognizedTestRun, existing: readonly string[]): string {
  const omitted = run.inexact === true || existing.length < run.targets.length;
  const text = `${EffectArray.join([run.runner, ...existing], ' ')}${omitted ? ARGUMENTS_OMITTED : ''}`;
  return text.length <= MAX_MEMORY_OUTCOME_COMMAND_LENGTH ? text : `${run.runner}${ARGUMENTS_OMITTED}`;
}

/** Whether the path part of a target exists in the worktree and its name part, if any, is a plain identifier. */
const targetExists = Effect.fn('testRuns.targetExists')(function* (
  runner: RecognizedTestRun['runner'],
  target: string,
  worktreeRoot: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bazel = runner === 'bazel-test';
  const packages = bazel || runner === 'go-test';
  const label = bazel ? EffectString.slice(2)(target) : target;
  const nameAt = Option.getOrElse(EffectString.indexOf(bazel ? ':' : '::')(label), () => label.length);
  const name = EffectString.slice(nameAt)(label);
  if (name !== '' && !(bazel ? BAZEL_TARGET_NAME : PYTEST_NODE_NAMES).test(name)) return false;
  const named = EffectString.slice(0, nameAt)(label);
  const location = packages && EffectString.endsWith('/...')(named) ? EffectString.slice(0, -4)(named) : named;
  const root = location === (bazel ? '' : '.');
  // Only a canonical path is compared with the disk: `<text>/../src` would pass through a name that does not exist.
  if (!root && EffectArray.some(EffectString.split('/')(location), part => /^\.{0,2}$/u.test(part))) return false;
  const resolved = yield* fs.realPath(path.join(worktreeRoot, location)).pipe(Effect.option);
  if (Option.isNone(resolved)) return false;
  if (resolved.value !== worktreeRoot && !EffectString.startsWith(`${worktreeRoot}/`)(resolved.value)) return false;
  return !packages || (yield* fs.stat(resolved.value)).type === 'Directory';
});

/** The newest matching run of the host session, or why there is none. */
const observeOutcomeRun = Effect.fn('testRuns.observeOutcomeRun')(function* (
  home: string,
  command: OutcomeCommand,
  result: MemoryOutcomeResult,
  hostSessionId: string | undefined,
) {
  if (hostSessionId === undefined)
    return 'this host does not identify the agent session, so no captured run can be tied to it';
  const runs = yield* listCurrentSessionTestRuns(home, command.worktreeRoot, hostSessionId);
  if (runs === undefined)
    return 'this session has no current capture in this worktree: capture may not be installed, or another session was active later';
  return (
    decideOutcomeRun(EffectArray.flatMap(runs, decidableRun), command.run, result) ??
    'no related test run was captured in this session'
  );
});

/** One bounded line of text: control characters and line separators become spaces. */
function headerText(text: string, maximum: number): string {
  const line = EffectString.trim(EffectString.replace(/[\p{Cc}\u2028\u2029]+/gu, ' ')(text));
  const bounded = line.length <= maximum ? line : `${EffectString.slice(0, maximum - 1)(line)}…`;
  return EffectString.replace(/\p{Cs}/gu, '')(bounded);
}
