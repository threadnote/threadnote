import {Array as EffectArray, Console, Effect, FileSystem, Result} from 'effect';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {dropForgottenFromRecall} from '../../memory/forget_index.js';
import {runForget} from '../../memory/index.js';

/** Forget each memory, delete the folder, and then refresh the search indexes one time. */
export const forgetMemoryFolder = Effect.fn('manager.forgetMemoryFolder')(function* (
  config: RuntimeConfig,
  folderPath: string,
  uris: readonly string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const removal = yield* Effect.forEach(uris, uri => runForget(config, uri, {deferRecallIndexRefresh: true}), {
    discard: true,
  }).pipe(Effect.andThen(fs.remove(folderPath, {force: true, recursive: true})), Effect.result);
  // A failure can leave some files deleted, so the indexes need the refresh in each case.
  const pending = yield* dropForgottenFromRecall(config, uris);
  if (pending !== undefined) yield* Console.warn(pending);
  if (Result.isFailure(removal)) return yield* Effect.fail(removal.failure);
});

/** Refresh the search indexes one time after a bulk forget, and add the notice to each item. */
export const finishBulkForget = Effect.fn('manager.finishBulkForget')(function* <
  Item extends {readonly ok: boolean; readonly error?: string; readonly output?: string; readonly uri: string},
>(config: RuntimeConfig, results: readonly Item[]) {
  // A failed item can also be deleted already, so the refresh covers each requested memory.
  const pending = yield* dropForgottenFromRecall(
    config,
    EffectArray.map(results, result => result.uri),
  );
  if (pending === undefined) return results;
  return EffectArray.map(results, result =>
    result.ok
      ? {...result, output: EffectArray.join([result.output ?? '', pending], '\n')}
      : {...result, error: EffectArray.join([result.error ?? '', pending], '\n')},
  );
});
