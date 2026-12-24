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

/**
 * The lock is next to the home, so it also protects a home that does not exist yet or is erased. A home that is the
 * root of a mounted disk can have a parent directory without write access; its lock is in the home.
 */
export const setupMutationLockPath = Effect.fn('setup.mutationLockPath')(function* (agentContextHome: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* realHomePath(agentContextHome);
  const writable = (directory: string) =>
    fs.access(directory, {writable: true}).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );
  return (yield* writable(home)) && !(yield* writable(path.dirname(home)))
    ? path.join(home, '.setup-mutation.lock')
    : `${home}.setup-mutation.lock`;
});

export function withSetupMutationLock<A, E, R>(agentContextHome: string, effect: Effect.Effect<A, E, R>) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const lockPath = yield* setupMutationLockPath(agentContextHome);
    return yield* withExclusiveFileLock(fs, lockPath, SETUP_LOCK_OPTIONS, effect);
  });
}
