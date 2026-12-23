import {Effect, FileSystem, Path} from 'effect';
import * as EffectString from 'effect/String';
import {resolveWorktreeRoot} from '../semantic/worktree_root.js';

/** The files that link a worktree to its repository hold one path. */
const MAXIMUM_LINK_BYTES = 8 * 1_024;

const readLink = Effect.fn('contextBrief.readGitLink')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem;
  const info = yield* fs.stat(file);
  if (info.type !== 'File' || info.size > MAXIMUM_LINK_BYTES) return undefined;
  const target = EffectString.trim(yield* fs.readFileString(file));
  return target === '' || /[\0\r\n]/u.test(target) ? undefined : target;
});

/**
 * The canonical common Git folder of a worktree root, from the `.git` files only, or undefined when they do not prove
 * one. A linked worktree must be registered in that folder and the registration must name this worktree, so a foreign
 * folder cannot pose as a worktree of the repository.
 */
const commonGitDirectory = Effect.fn('contextBrief.commonGitDirectory')(
  function* (root: string) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const entry = path.join(root, '.git');
    const isDirectory = (yield* fs.stat(entry)).type === 'Directory';
    const link = isDirectory ? undefined : /^gitdir:\s*(.+)$/u.exec((yield* readLink(entry)) ?? '')?.[1];
    if (!isDirectory && link === undefined) return undefined;
    const own = yield* fs.realPath(link === undefined ? entry : path.resolve(root, link));
    const commonFile = path.join(own, 'commondir');
    if (isDirectory || !(yield* fs.exists(commonFile))) {
      // A submodule has its own folder. The folder `<root>/.git` belongs to that root only.
      return path.basename(own) === '.git' && path.dirname(own) !== root ? undefined : own;
    }
    const commonLink = yield* readLink(commonFile);
    const backLink = yield* readLink(path.join(own, 'gitdir'));
    if (commonLink === undefined || backLink === undefined) return undefined;
    const common = yield* fs.realPath(path.resolve(own, commonLink));
    if (path.dirname(own) !== path.join(common, 'worktrees')) return undefined;
    return (yield* fs.realPath(path.resolve(own, backLink))) === entry ? common : undefined;
  },
  Effect.orElseSucceed(() => undefined),
);

/**
 * The worktree root of a canonical file when it belongs to the repository of the session folder, else undefined. It
 * starts no Git process, because a foreign repository can name programs in its configuration.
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
  const common = yield* commonGitDirectory(root);
  return common !== undefined && common === (yield* commonGitDirectory(sessionRoot))
    ? {isSessionWorktree: false, root}
    : undefined;
});
