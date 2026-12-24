import {Effect, FileSystem, Path} from 'effect';
import {withExclusiveFileLock} from '@threadnote/platform/file/lock';

const SETUP_LOCK_OPTIONS = {
  retryIntervalMilliseconds: 50,
  staleAfterMilliseconds: 60_000,
  waitTimeoutMilliseconds: 60_000,
} as const;

/** The one path of a data home that is a symbolic link. A missing home and a dangling link keep the given path. */
export const realHomePath = Effect.fn('setup.realHomePath')(function* (agentContextHome: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = path.resolve(agentContextHome);
  return yield* fs.realPath(home).pipe(Effect.orElseSucceed(() => home));
});

const outerLockPath = (home: string) => `${home}.setup-mutation.lock`;
const innerLockPath = (home: string) => `${home}/.setup-mutation.lock`;
export const setupMutationLockPaths = (home: string) => [outerLockPath(home), innerLockPath(home)] as const;

/**
 * Every process that can change an existing home takes the lock in it. The lock next to the home comes first. It
 * protects a home that does not exist yet, and it is the only lock of older versions. A process that cannot write
 * there, for example when the home is the root of a mounted disk, uses only the lock in the home.
 */
export function withSetupMutationLock<A, E, R>(agentContextHome: string, effect: Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* realHomePath(agentContextHome);
    const writable = (directory: string) =>
      fs.access(directory, {writable: true}).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      );
    const inner = Effect.gen(function* () {
      if (!(yield* writable(home))) return yield* effect;
      const options = {...SETUP_LOCK_OPTIONS, createParentDirectory: false};
      return yield* withExclusiveFileLock(fs, innerLockPath(home), options, effect);
    });
    const onlyInner = (yield* writable(home)) && !(yield* writable(path.dirname(home)));
    return yield* onlyInner ? inner : withExclusiveFileLock(fs, outerLockPath(home), SETUP_LOCK_OPTIONS, inner);
  });
}
