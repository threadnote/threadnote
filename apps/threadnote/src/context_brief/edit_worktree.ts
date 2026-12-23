import {Effect, FileSystem, Option, Path} from 'effect';
import {canonicalFileUri} from '@threadnote/semantic/contracts';
import {resolveSemanticRepository} from '../semantic/repository_scope.js';
import {resolveWorktreeRoot} from '../semantic/worktree_root.js';

/**
 * The worktree root of a canonical file when it belongs to the repository of the session folder, else undefined. It
 * starts no Git process, because a foreign repository can name programs in its configuration. A submodule and a main
 * worktree with a separate Git directory match only as the session worktree itself.
 */
export const resolveEditWorktree = Effect.fn('contextBrief.resolveEditWorktree')(function* (
  sessionDirectory: string,
  file: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const sessionRoot = yield* resolveWorktreeRoot(sessionDirectory);
  const root = yield* resolveWorktreeRoot(path.dirname(file));
  if (root === sessionRoot) {
    return (yield* fs.exists(path.join(root, '.git'))) ? {isSessionWorktree: true, root} : undefined;
  }
  const repositoryOf = (directory: string) =>
    path.toFileUrl(directory).pipe(Effect.flatMap(url => resolveSemanticRepository(canonicalFileUri(url.href))));
  const repository = yield* repositoryOf(root);
  return Option.isSome(repository) && repository.value === Option.getOrUndefined(yield* repositoryOf(sessionRoot))
    ? {isSessionWorktree: false, root}
    : undefined;
});
