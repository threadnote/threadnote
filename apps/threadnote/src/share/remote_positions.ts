import {Array as EffectArray, Effect, FileSystem, Option, Path, String as EffectString} from 'effect';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {DEFAULT_GIT_REMOTE_NAME, ShareOperationError} from './core.js';
import {gitRequired} from './git.js';
import {GIT_COMMIT_ID} from './purge_tombstone.js';

/**
 * The earlier positions of the remote branch tell a rewritten history from local work, but only for the remote that
 * they belong to: a new remote URL without the old commits must not look like a rewritten history, because then a sync
 * would remove every memory.
 *
 * This file in the Git directory has one entry in each line:
 * - `url <hash>`: the remote URL that the known positions belong to. A hash, because a URL can hold a password. Without
 *   it, the positions belong to the URL in the team settings.
 * - `waiting <commit> <ref>`: a position of an earlier URL that its ref still has, because the new remote did not
 *   answer with that branch yet.
 * - `earlier <commit>`: a commit that the remote at an earlier URL had, until a sync found out that no local commit
 *   before it can go to the new remote by mistake.
 */
const REMOTE_FILE = 'threadnote-share-remote';
const TRACKING = `refs/remotes/${DEFAULT_GIT_REMOTE_NAME}/`;

/** The clone of a share, with its Git directory. One command finds that directory for a whole sync. */
export interface ShareClone {
  readonly gitDir: string;
  readonly worktree: string;
}

interface TrackingRef {
  readonly commit: string;
  readonly ref: string;
}

interface RemoteRecord {
  readonly earlier: readonly string[];
  readonly url?: string;
  readonly waiting: readonly TrackingRef[];
}

const lines = (text: string) => EffectArray.filter(EffectString.split('\n')(text), line => line !== '');

export const openShareClone = Effect.fn('share.openClone')(function* (worktree: string) {
  const path = yield* Path.Path;
  const gitDir = EffectString.trim(yield* gitRequired(worktree, ['rev-parse', '--absolute-git-dir']));
  if (gitDir === '')
    return yield* ShareOperationError.make({message: `Git did not name its directory of ${worktree}.`});
  return {gitDir: path.resolve(gitDir), worktree} satisfies ShareClone;
});

/** Writes a file in the Git directory. A crash leaves the old file or the new one, and no part of one. */
export const writeGitFile = Effect.fn('share.writeGitFile')(function* (
  {gitDir}: ShareClone,
  name: string,
  content: readonly string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(gitDir, name);
  yield* fs.writeFileString(
    `${file}.new`,
    EffectArray.join(
      EffectArray.map(content, line => `${line}\n`),
      '',
    ),
  );
  yield* fs.rename(`${file}.new`, file);
});

/** The lines of a file in the Git directory; none without the file. */
export const readGitFile = Effect.fn('share.readGitFile')(function* ({gitDir}: ShareClone, name: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(gitDir, name);
  return (yield* fs.exists(file)) ? lines(yield* fs.readFileString(file)) : [];
});

/**
 * The checked out branch with its commit, its remote-tracking ref and the commit of that; `undefined` for what does not
 * exist, such as all of it during a rebase. `tracking` has every ref of the share remote, which needs no branch.
 */
export const shareBranches = Effect.fn('share.branches')(function* ({worktree}: ShareClone) {
  const refs = EffectArray.map(
    lines(
      yield* gitRequired(worktree, [
        'for-each-ref',
        '--format=%(HEAD)%(objectname) %(refname) %(upstream)',
        'refs/heads',
        'refs/remotes',
      ]),
    ),
    line => {
      const [commit = '', ref = '', upstream = ''] = EffectString.split(' ')(EffectString.slice(1)(line));
      return {checkedOut: EffectString.startsWith('*')(line), commit, ref, upstream};
    },
  );
  const current = Option.getOrUndefined(EffectArray.findFirst(refs, entry => entry.checkedOut));
  const upstream = Option.getOrUndefined(EffectArray.findFirst(refs, entry => entry.ref === current?.upstream));
  return {
    branch: current?.ref,
    head: current?.commit,
    ref: upstream?.ref,
    tip: upstream?.commit,
    tracking: EffectArray.filter(refs, entry => EffectString.startsWith(TRACKING)(entry.ref)),
  };
});

const readRemote = Effect.fn('share.readRemoteOfPositions')(function* (clone: ShareClone) {
  const entries = EffectArray.map(yield* readGitFile(clone, REMOTE_FILE), EffectString.split(' '));
  const of = (kind: string) => EffectArray.filter(entries, ([name, value]) => name === kind && value !== undefined);
  return {
    earlier: EffectArray.filter(
      EffectArray.map(of('earlier'), ([, commit = '']) => commit),
      commit => GIT_COMMIT_ID.test(commit),
    ),
    waiting: EffectArray.map(of('waiting'), ([, commit = '', ref = '']) => ({commit, ref})),
    ...(of('url').length === 0 ? {} : {url: of('url')[0][1]}),
  } satisfies RemoteRecord;
});

const writeRemote = (clone: ShareClone, {earlier, url, waiting}: RemoteRecord) =>
  writeGitFile(clone, REMOTE_FILE, [
    ...(url === undefined ? [] : [`url ${url}`]),
    ...new Set(EffectArray.map(waiting, ({commit, ref}) => `waiting ${commit} ${ref}`)),
    ...new Set(EffectArray.map(earlier, commit => `earlier ${commit}`)),
  ]);

/** The commits that only a remote at an earlier URL is known to have had. See `REMOTE_FILE`. */
export const earlierSharePositions = readRemote;

/** Forgets the commits of the earlier remote, after a sync found that none of them goes to the new one by mistake. */
export const forgetEarlierPositions = Effect.fn('share.forgetEarlierPositions')(function* (clone: ShareClone) {
  yield* writeRemote(clone, {...(yield* readRemote(clone)), earlier: []});
});

/** Empties the reflog of one ref. Git has no reflog for each ref, and then the command would fail. */
export const expireReflog = Effect.fn('share.expireReflog')(function* (worktree: string, ref: string) {
  const entry = yield* gitRequired(worktree, ['reflog', 'show', '--format=%H', '--max-count=1', ref, '--']);
  if (entry !== '') yield* gitRequired(worktree, ['reflog', 'expire', '--expire=now', '--expire-unreachable=now', ref]);
});

/**
 * Runs a fetch of the share remote and keeps the known positions of the remote branch true. `remote` is the URL in the
 * team settings. `moved` says that the user named the remote again, so the known positions do not count even when the
 * URL is the same. Nothing here needs a checked out branch, so an open rebase changes nothing. Returns the result of the
 * fetch, and the position before it when that one belongs to the same remote.
 */
export const fetchSharePositions = Effect.fn('share.fetchPositions')(function* <
  A extends {readonly exitCode: number},
  E,
  R,
>(clone: ShareClone, remote: string, fetch: Effect.Effect<A, E, R>, moved = false) {
  const {worktree} = clone;
  const known = yield* readRemote(clone);
  const url = sha256HexSync(
    EffectString.trim(
      yield* gitRequired(worktree, ['config', '--get', `remote.${DEFAULT_GIT_REMOTE_NAME}.url`], {accepted: [1]}),
    ),
  );
  const before = yield* shareBranches(clone);
  let record: RemoteRecord = known;
  if (moved || url !== (known.url ?? sha256HexSync(EffectString.trim(remote)))) {
    // The file comes last: a crash before it starts again here, and the refs still have their positions.
    for (const {ref} of before.tracking) yield* expireReflog(worktree, ref);
    record = {...known, url, waiting: [...known.waiting, ...before.tracking]};
    yield* writeRemote(clone, record);
  }
  // During a rebase there is no branch, and then each ref counts.
  const waits = EffectArray.some(record.waiting, ({ref}) => before.ref === undefined || ref === before.ref);
  const result = yield* fetch;
  if (waits && result.exitCode === 0) {
    const fetched = new Set(
      EffectArray.map(yield* readGitFile(clone, 'FETCH_HEAD'), line => EffectString.split('\t')(line)[0]),
    );
    // The new remote has these branches, so from now on each position is one of it. An empty remote leaves the refs.
    const answered = new Set(
      EffectArray.map(
        EffectArray.filter((yield* shareBranches(clone)).tracking, ({commit}) => fetched.has(commit)),
        ({ref}) => ref,
      ),
    );
    if (EffectArray.some(record.waiting, ({ref}) => answered.has(ref))) {
      for (const ref of answered) yield* expireReflog(worktree, ref);
      yield* writeRemote(clone, {
        ...record,
        earlier: [
          ...record.earlier,
          ...EffectArray.map(
            EffectArray.filter(record.waiting, ({ref}) => answered.has(ref)),
            ({commit}) => commit,
          ),
        ],
        waiting: EffectArray.filter(record.waiting, ({ref}) => !answered.has(ref)),
      });
    }
  }
  return {result, upstreamBefore: waits ? undefined : before.tip};
});
