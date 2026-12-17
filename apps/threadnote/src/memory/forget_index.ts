import {Effect} from 'effect';
import {
  type DerivedIndexRefreshOutcome,
  refreshArchivedRecallIndex,
  refreshRecallDerivedIndexesAfterCanonicalMutation,
} from '@threadnote/recall/mcp/refresh';
import type {RuntimeConfig} from '@threadnote/workspace/config';

/**
 * Remove forgotten memories from both search indexes before the caller reports success. The files are already gone, so
 * a failure here is not an error: the result is the notice that the user must see.
 */
export const dropForgottenFromRecall = Effect.fn('memory.dropForgottenFromRecall')(function* (
  config: RuntimeConfig,
  uris: readonly string[],
) {
  if (uris.length === 0) return undefined;
  const active: DerivedIndexRefreshOutcome = yield* refreshRecallDerivedIndexesAfterCanonicalMutation(config, uris);
  const archived = yield* refreshArchivedRecallIndex(config);
  if (active.state === 'blocked' || (active.state === 'deferred' && active.lexicalPending === true))
    return 'The memory is deleted, but its words are still in the local search index. Run `threadnote index rebuild` to remove them now.';
  if (archived === 'queued')
    return 'The memory is deleted, but its words are still in the local index of archived memories. A background refresh that removes them is queued.';
  if (archived === 'pending')
    return 'The memory is deleted, but its words are still in the local index of archived memories. Run `threadnote recall --include-archived "refresh"` later to queue their removal.';
  return undefined;
});
