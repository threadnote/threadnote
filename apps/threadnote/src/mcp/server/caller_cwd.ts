import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Effect, FileSystem, Path} from 'effect';

/** The sentence for an absolute directory that is not on this computer. Any other observation gives no sentence. */
export const missingCallerCwd = Effect.fn('mcp.missingCallerCwd')(function* (callerCwd: string | undefined) {
  if (callerCwd === undefined || !(yield* Path.Path).isAbsolute(callerCwd)) return undefined;
  const missing = yield* (yield* FileSystem.FileSystem).stat(callerCwd).pipe(
    Effect.as(false),
    Effect.catch(error => Effect.succeed(error.reason._tag === 'NotFound')),
  );
  return missing ? `callerCwd does not exist on this computer: ${JSON.stringify(callerCwd)}.` : undefined;
});

/** A save must not fail because the checkout is gone, so the receipt says what the note does not have. */
export const withMissingCallerCwdNotice = Effect.fn('mcp.withMissingCallerCwdNotice')(function* (
  result: CallToolResult,
  callerCwd: string | undefined,
) {
  if (result.isError === true) return result;
  const missing = yield* missingCallerCwd(callerCwd);
  if (missing === undefined) return result;
  const text = `${missing} The note was saved without a repository, branch or code reference from it.`;
  return {...result, content: [...result.content, {type: 'text' as const, text}]};
});
