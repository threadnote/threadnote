import * as Effect from 'effect/Effect';
import * as FileSystem from 'effect/FileSystem';
import {isWindowsSharingViolation} from './lock.js';
import {runtimePlatform} from '../system.js';

const RETRY_INTERVAL_MILLISECONDS = 25;
const RETRY_LIMIT = 40;

/**
 * Renames a prepared file over a state file that readers open without a lock. Windows refuses the rename while another
 * handle holds the destination, so that refusal is tried again for at most one second. The rename is atomic, so a
 * refused attempt changed nothing. Every other failure, and every failure on another platform, is returned at once.
 * Call it under the lock that serializes the writers of `destination`.
 */
export const replaceFileWithReaders = Effect.fnUntraced(function* (
  temporary: string,
  destination: string,
  platform: NodeJS.Platform = runtimePlatform,
) {
  const fs = yield* FileSystem.FileSystem;
  for (let retry = 0; ; retry += 1) {
    const renamed = yield* fs.rename(temporary, destination).pipe(Effect.result);
    if (renamed._tag === 'Success') return;
    if (retry >= RETRY_LIMIT || !isWindowsSharingViolation(renamed.failure, platform)) return yield* renamed.failure;
    yield* Effect.sleep(RETRY_INTERVAL_MILLISECONDS);
  }
});
