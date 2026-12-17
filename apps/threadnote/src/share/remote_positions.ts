import {Array as EffectArray, Effect, FileSystem, Path, String as EffectString} from 'effect';
import {DEFAULT_GIT_REMOTE_NAME, ShareOperationError} from './core.js';
import {gitRequired} from './git.js';

/**
 * The earlier positions of the remote branch tell a rewritten history from local work, but only for the remote that
 * they belong to: a new remote URL without the old commits must not look like a rewritten history, because then a sync
 * would remove every memory.
 *
 * In the Git directory: the remote URL that the known positions belong to. After it, the positions of an earlier URL,
 * until the new one has answered. Without the file, the positions belong to the URL in the team settings.
 */
const REMOTE_FILE = 'threadnote-share-remote';

const lines = (text: string) => EffectArray.filter(EffectString.split('\n')(text), line => line !== '');

export const gitPath = Effect.fn('share.gitPath')(function* (worktree: string, name: string) {
  const path = yield* Path.Path;
  const file = EffectString.trim(yield* gitRequired(worktree, ['rev-parse', '--git-path', name]));
  if (file === '')
    return yield* ShareOperationError.make({message: `Git did not name the place of ${name} in ${worktree}.`});
  return path.resolve(worktree, file);
});

/** The local branch, its remote-tracking ref, and the commit of that ref; `undefined` for what does not exist. */
export const shareUpstream = Effect.fn('share.upstream')(function* (worktree: string) {
  const branch = EffectString.trim(yield* gitRequired(worktree, ['symbolic-ref', '--quiet', 'HEAD'], {accepted: [1]}));
  if (branch === '') return {branch, ref: undefined, tip: undefined};
  const ref = EffectString.trim(yield* gitRequired(worktree, ['for-each-ref', '--format=%(upstream)', branch]));
  const tip =
    ref === '' ? '' : EffectString.trim(yield* gitRequired(worktree, ['for-each-ref', '--format=%(objectname)', ref]));
  return {branch, ref: ref === '' ? undefined : ref, tip: tip === '' ? undefined : tip};
});

const readRemote = Effect.fn('share.readRemoteOfPositions')(function* (worktree: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* gitPath(worktree, REMOTE_FILE);
  const [url, ...foreign] = (yield* fs.exists(file)) ? lines(yield* fs.readFileString(file)) : [];
  return {file, foreign, url};
});

/** The positions that belong to an earlier remote URL. */
export const foreignSharePositions = (worktree: string) => Effect.map(readRemote(worktree), ({foreign}) => foreign);

/** Empties the reflog of one ref. Git has no reflog for each ref, and then the command would fail. */
export const expireReflog = Effect.fn('share.expireReflog')(function* (worktree: string, ref: string) {
  const entry = yield* gitRequired(worktree, ['reflog', 'show', '--format=%H', '--max-count=1', ref, '--']);
  if (entry !== '') yield* gitRequired(worktree, ['reflog', 'expire', '--expire=now', '--expire-unreachable=now', ref]);
});

/**
 * Runs a fetch of the share remote and keeps the known positions of the remote branch true. `remote` is the URL in the
 * team settings. Returns the result of the fetch, and the position before it when that one belongs to the same remote.
 */
export const fetchSharePositions = Effect.fn('share.fetchPositions')(function* <
  A extends {readonly exitCode: number},
  E,
  R,
>(worktree: string, remote: string, fetch: Effect.Effect<A, E, R>) {
  const fs = yield* FileSystem.FileSystem;
  const known = yield* readRemote(worktree);
  const url = EffectString.trim(
    yield* gitRequired(worktree, ['config', '--get', `remote.${DEFAULT_GIT_REMOTE_NAME}.url`], {accepted: [1]}),
  );
  const before = yield* shareUpstream(worktree);
  let foreign: readonly string[] = known.foreign;
  if (url !== (known.url ?? remote)) {
    if (before.ref !== undefined && before.tip !== undefined) {
      // The file comes last: a crash before it starts again here.
      yield* expireReflog(worktree, before.ref);
      foreign = [...new Set([...foreign, before.tip])];
    }
    yield* fs.writeFileString(known.file, `${EffectArray.join([url, ...foreign], '\n')}\n`);
  }
  const result = yield* fetch;
  if (foreign.length > 0 && result.exitCode === 0) {
    const {ref, tip} = yield* shareUpstream(worktree);
    const heads = yield* gitPath(worktree, 'FETCH_HEAD');
    const fetched = (yield* fs.exists(heads)) ? lines(yield* fs.readFileString(heads)) : [];
    // The new remote has the branch, so from now on every position is one of it. An empty remote leaves the ref alone.
    if (ref !== undefined && tip !== undefined && EffectArray.some(fetched, EffectString.startsWith(tip))) {
      yield* expireReflog(worktree, ref);
      yield* fs.writeFileString(known.file, `${url}\n`);
    }
  }
  return {result, upstreamBefore: foreign.length > 0 ? undefined : before.tip};
});
