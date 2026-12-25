import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';

/** The sentence for an absolute directory that is not on this computer. Any other observation gives no sentence. */
export const missingCallerCwd = Effect.fn('mcp.missingCallerCwd')(function* (callerCwd: string | undefined) {
  if (callerCwd === undefined || !(yield* Path.Path).isAbsolute(callerCwd)) return undefined;
  const missing = yield* (yield* FileSystem.FileSystem).stat(callerCwd).pipe(
    Effect.as(false),
    Effect.catch(error => Effect.succeed(error.reason._tag === 'NotFound')),
  );
  return missing ? `callerCwd does not exist on this computer: ${JSON.stringify(callerCwd)}.` : undefined;
});

/** A save must not fail because the checkout is gone. The save can still be in progress or refused here. */
export const withMissingCallerCwdNotice = Effect.fn('mcp.withMissingCallerCwdNotice')(function* (
  result: CallToolResult,
  callerCwd: string | undefined,
) {
  if (result.isError === true) return result;
  const missing = yield* missingCallerCwd(callerCwd);
  if (missing === undefined) return result;
  const text = `${missing} A note saved with it has no repository, branch or code reference.`;
  // A handoff worker gives its result with the notice.
  if (EffectArray.some(result.content, part => part.type === 'text' && part.text === text)) return result;
  return {...result, content: [...result.content, {type: 'text' as const, text}]};
});
