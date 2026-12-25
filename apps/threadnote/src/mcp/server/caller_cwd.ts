import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Array as EffectArray, Effect, FileSystem, Path, Result} from 'effect';

/** Why callerCwd names no directory on this computer. Any other observation gives no problem. */
export const callerCwdProblem = Effect.fn('mcp.callerCwdProblem')(function* (callerCwd: string | undefined) {
  if (callerCwd === undefined) return undefined;
  const value = JSON.stringify(callerCwd);
  if (!(yield* Path.Path).isAbsolute(callerCwd))
    return {kind: 'relative' as const, text: `callerCwd is not an absolute path: ${value}.`};
  const info = yield* (yield* FileSystem.FileSystem).stat(callerCwd).pipe(Effect.result);
  if (Result.isFailure(info) && info.failure.reason._tag === 'NotFound')
    return {kind: 'missing' as const, text: `callerCwd does not exist on this computer: ${value}.`};
  // BadResource is a path below a file.
  if (Result.isSuccess(info) ? info.success.type === 'File' : info.failure.reason._tag === 'BadResource')
    return {kind: 'file' as const, text: `callerCwd is not a directory: ${value}.`};
  return undefined;
});

/** A save must not fail because the checkout is gone. The save can still be in progress or refused here. */
export const withCallerCwdNotice = Effect.fn('mcp.withCallerCwdNotice')(function* (
  result: CallToolResult,
  callerCwd: string | undefined,
) {
  if (result.isError === true) return result;
  const problem = yield* callerCwdProblem(callerCwd);
  if (problem === undefined) return result;
  const text = `${problem.text} A note saved with it has no repository, branch or code reference.`;
  // A handoff worker gives its result with the notice.
  if (EffectArray.some(result.content, part => part.type === 'text' && part.text === text)) return result;
  return {...result, content: [...result.content, {type: 'text' as const, text}]};
});
