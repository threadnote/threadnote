import {Effect} from 'effect';
import {readLocalMemoryRecordsByUri} from '@threadnote/memory/local-path';
import {fromPromise} from '@threadnote/platform/errors';
import {runtimeLstat} from '@threadnote/platform/system';
import {recallReadySourceKey, RecallReadyWorkerScope} from './read_policy.js';

/** Hydrate memories, and parse none again whose unchanged file this worker already validated. */
export const readReadyMemoryRecords = Effect.fn('recall.readReadyMemoryRecords')(function* (
  config: Parameters<typeof readLocalMemoryRecordsByUri>[0],
  uris: readonly string[],
) {
  const sources = (yield* RecallReadyWorkerScope)?.validatedSources;
  return yield* readLocalMemoryRecordsByUri(
    config,
    uris,
    sources &&
      ((uri, filename) =>
        fromPromise('recall.statReadySource', () => runtimeLstat(filename)).pipe(
          Effect.map(info => sources.get(recallReadySourceKey(uri, info))?.memory),
          Effect.orElseSucceed(() => undefined),
        )),
  );
});
