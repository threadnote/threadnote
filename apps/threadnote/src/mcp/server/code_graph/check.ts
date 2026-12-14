import {Effect, Path} from 'effect';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {SystemInfo} from '@threadnote/platform/system';
import {readPrefinishCheck} from '../../../context_check/prefinish.js';
import {argumentError} from '../common.js';
import {
  evidenceResult,
  localReadArguments,
  readyReadGuard,
  unavailableResult,
  withRequestDeadline,
} from './contract.js';

/**
 * inspect_code_graph operation=check: the pre-finish check of the caller worktree against `base`, or the merge base
 * with the default branch. Captured test runs count only for the host session that Claude Code passes to this
 * process in CLAUDE_CODE_SESSION_ID; other hosts get an unknown run status.
 */
export function codeGraphCheckMcpResult(
  config: RuntimeConfig,
  input: {
    readonly callerCwd: string;
    readonly base?: string;
    readonly budgetTokens?: number;
    readonly executionBudgetMilliseconds: number;
    readonly project?: string;
    readonly responseFormat?: 'agent' | 'dual' | 'text';
    /** Names of the given parameters that operation=check does not use. */
    readonly unsupported: readonly string[];
  },
) {
  const checked = localReadArguments('check', 'callerCwd, base, project, budgetTokens and responseFormat', input);
  if ('error' in checked) return Effect.succeed(checked.error);
  const {output, project} = checked;
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    if (!path.isAbsolute(input.callerCwd))
      return argumentError('inspect_code_graph callerCwd must be an absolute workspace path.');
    const system = yield* SystemInfo;
    const sessionId = system.environment().CLAUDE_CODE_SESSION_ID;
    const read = yield* readPrefinishCheck(config, {
      cwd: input.callerCwd,
      output,
      beforeRead: yield* readyReadGuard(config, input.callerCwd, project, 'the pre-finish check'),
      ...(input.base === undefined ? {} : {base: input.base}),
      ...(input.budgetTokens === undefined ? {} : {maximumTokens: input.budgetTokens}),
      ...(project === undefined ? {} : {project}),
      ...(sessionId === undefined ? {} : {sessionId}),
    });
    if ('unavailable' in read) return unavailableResult(read, project);
    return evidenceResult(output, read.text, read.report);
  }).pipe(
    withRequestDeadline(
      input.executionBudgetMilliseconds,
      'The pre-finish check did not finish within the request deadline. Retry, or name a closer base.',
    ),
  );
}
