import {it as effectIt} from '@effect/vitest';
import {Effect, Fiber, FileSystem, PlatformError} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {replaceFileWithReaders} from '@threadnote/platform/file/replace';

/** A destination that a reader holds open for the first `refusals` renames. */
const heldDestination = (refusals: number, tag: 'PermissionDenied' | 'NotFound' = 'PermissionDenied') => {
  const held = {renames: 0};
  const fs = FileSystem.makeNoop({
    rename: (temporary, destination) =>
      Effect.suspend(() => {
        held.renames += 1;
        return held.renames <= refusals
          ? Effect.fail(
              PlatformError.systemError({
                _tag: tag,
                module: 'FileSystem',
                method: 'rename',
                pathOrDescriptor: `${temporary} ${destination}`,
              }),
            )
          : Effect.void;
      }),
  });
  return {fs, held};
};

const replaceOn = (platform: NodeJS.Platform, fs: FileSystem.FileSystem) =>
  Effect.gen(function* () {
    const replacing = yield* replaceFileWithReaders('state.json.tmp', 'state.json', platform).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.result,
      Effect.forkChild,
    );
    yield* TestClock.adjust('2 seconds');
    return yield* Fiber.join(replacing);
  });

describe('file replacement under readers', () => {
  effectIt.effect('replaces a state file on Windows after its reader closes it', () =>
    Effect.gen(function* () {
      const {fs, held} = heldDestination(3);
      expect((yield* replaceOn('win32', fs))._tag).toBe('Success');
      expect(held.renames).toBe(4);
    }),
  );

  effectIt.effect('returns the refusal of a reader that never closes the file after a bounded wait', () =>
    Effect.gen(function* () {
      const {fs, held} = heldDestination(Number.POSITIVE_INFINITY);
      expect((yield* replaceOn('win32', fs))._tag).toBe('Failure');
      expect(held.renames).toBe(41);
    }),
  );

  effectIt.effect('returns another failure, and any failure on another platform, at once', () =>
    Effect.gen(function* () {
      const missing = heldDestination(1, 'NotFound');
      expect((yield* replaceOn('win32', missing.fs))._tag).toBe('Failure');
      expect(missing.held.renames).toBe(1);
      const denied = heldDestination(1);
      expect((yield* replaceOn('linux', denied.fs))._tag).toBe('Failure');
      expect(denied.held.renames).toBe(1);
    }),
  );
});
