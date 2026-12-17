import {Cause, Effect} from 'effect';
import {loadRecallIndexData, RECALL_NOT_INITIALIZED_REASON, recallIndexStatus} from '@threadnote/recall/index';
import {refreshRecallDerivedIndexesAfterCanonicalMutation} from '@threadnote/recall/mcp/refresh';
import type {RuntimeConfig} from '@threadnote/workspace/config';

const NOT_BUILT_REASON = 'not built; run `threadnote repair`';

/** Archived memories have their own index. It exists only after a recall that included them. */
const refreshInactiveIndex = Effect.fn('memory.refreshInactiveIndexAfterForget')(function* (config: RuntimeConfig) {
  const status = yield* recallIndexStatus(config, true);
  if (status.ready || status.reason === NOT_BUILT_REASON || status.reason === RECALL_NOT_INITIALIZED_REASON) return;
  yield* loadRecallIndexData(config, {includeInactive: true, memoryIds: []});
});

/**
 * Remove a forgotten memory from both search indexes before the caller reports success. The file is already gone, so a
 * failure here is not an error: the result is the notice that the user must see.
 */
export const dropForgottenFromRecall = Effect.fn('memory.dropForgottenFromRecall')(function* (
  config: RuntimeConfig,
  uri: string,
) {
  const active = yield* refreshRecallDerivedIndexesAfterCanonicalMutation(config, [uri]);
  const inactivePending = yield* refreshInactiveIndex(config).pipe(
    Effect.as(false),
    Effect.catchCauseIf(
      cause => !Cause.hasInterrupts(cause),
      () => Effect.succeed(true),
    ),
  );
  const pending =
    inactivePending ||
    active.state === 'blocked' ||
    (active.state === 'deferred' && 'lexicalPending' in active && active.lexicalPending === true);
  return pending
    ? `Removed ${uri}, but its words are still in the local search index. Run \`threadnote index rebuild\` to remove them now; otherwise the next index refresh does it.`
    : undefined;
});
