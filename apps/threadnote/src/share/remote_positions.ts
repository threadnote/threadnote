import {Array as EffectArray, Console, Effect, FileSystem, Option, Path, String as EffectString} from 'effect';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {runCommand} from '../utils.js';
import {DEFAULT_GIT_REMOTE_NAME, ShareOperationError} from './core.js';
import {gitRequired} from './git.js';

const TRACKING = `refs/remotes/${DEFAULT_GIT_REMOTE_NAME}/`;
/**
 * The Git setting of a clone with the hash of the remote URL that its known positions belong to. A hash, because a URL
 * can hold a password. With another URL, the remote can be an empty or an older copy or another share, and a push would
 * bring back what a purge removed there.
 */
const REMOTE_HASH = 'threadnote.shareremotehash';
/** The old remote can be gone, so it does not get more time than this. */
const OLD_REMOTE_TIMEOUT_MILLISECONDS = 30_000;
/** Git reads `.gitmodules` for a fetch otherwise, and a damaged one, which anyone can push, stops every later fetch. */
export const FETCH_NO_SUBMODULES = '--no-recurse-submodules';

/** The clone of a share, with its Git directory. One command finds that directory for a whole sync. */
export interface ShareClone {
  readonly gitDir: string;
  readonly worktree: string;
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
export const shareBranches = Effect.fn('share.branches')(function* ({worktree}: Pick<ShareClone, 'worktree'>) {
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
    remoteBranch: EffectString.startsWith(TRACKING)(current?.upstream ?? '')
      ? EffectString.slice(TRACKING.length)(current?.upstream ?? '')
      : undefined,
    tip: upstream?.commit,
    tracking: EffectArray.filter(refs, entry => EffectString.startsWith(TRACKING)(entry.ref)),
  };
});

/** Empties the reflog of one ref. Git has no reflog for each ref, and then the command would fail. */
export const expireReflog = Effect.fn('share.expireReflog')(function* (worktree: string, ref: string) {
  const entry = yield* gitRequired(worktree, ['reflog', 'show', '--format=%H', '--max-count=1', ref, '--']);
  if (entry !== '') yield* gitRequired(worktree, ['reflog', 'expire', '--expire=now', '--expire-unreachable=now', ref]);
});

/**
 * The newest of these commits that `commit` does not contain. Unlike `rev-list ^commit`, this does not trust the commit
 * dates: with wrong ones, that command also lists commits that `commit` contains.
 */
export const notContained = (worktree: string, commit: string, others: readonly string[]) =>
  others.length === 0
    ? Effect.succeed([])
    : Effect.map(gitRequired(worktree, ['merge-base', '--independent', commit, ...others]), text =>
        EffectArray.filter(lines(text), line => line !== commit),
      );

const urlHash = (url: string) => sha256HexSync(EffectString.trim(url));

const readShareRemote = Effect.fn('share.readRemote')(function* (worktree: string) {
  const entries = lines(
    yield* gitRequired(
      worktree,
      ['config', '--get-regexp', `^(remote\\.${DEFAULT_GIT_REMOTE_NAME}\\.url|${REMOTE_HASH})$`],
      {accepted: [1]},
    ),
  );
  const value = (key: string) =>
    Option.getOrUndefined(
      Option.map(EffectArray.findLast(entries, EffectString.startsWith(`${key} `)), EffectString.slice(key.length + 1)),
    );
  const url = value(`remote.${DEFAULT_GIT_REMOTE_NAME}.url`) ?? '';
  return {recorded: value(REMOTE_HASH), url};
});

const recordUrl = (worktree: string, url: string) => gitRequired(worktree, ['config', REMOTE_HASH, urlHash(url)]);

/** Records the present remote of a new clone. */
export const recordShareRemote = (worktree: string) =>
  Effect.flatMap(readShareRemote(worktree), ({url}) => recordUrl(worktree, url));

/**
 * A temporary repository that also sees the objects and the settings of the clone. The other history goes there, so a
 * refused remote leaves nothing in the clone, such as a memory that a purge removed.
 */
const openComparison = Effect.fn('share.openComparison')(function* (worktree: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-share-remote-'});
  const [objects = '', config = ''] = EffectArray.map(
    lines(yield* gitRequired(worktree, ['rev-parse', '--git-path', 'objects', '--git-path', 'config'])),
    name => EffectString.replaceAll('\\', '/')(path.resolve(worktree, name)),
  );
  yield* gitRequired(worktree, ['init', '--quiet', '--bare', directory]);
  yield* fs.makeDirectory(path.join(directory, 'objects', 'info'), {recursive: true});
  yield* fs.writeFileString(path.join(directory, 'objects', 'info', 'alternates'), `${objects}\n`);
  yield* fs.writeFileString(path.join(directory, 'config'), `[include]\n\tpath = ${JSON.stringify(config)}\n`, {
    flag: 'a',
  });
  return directory;
});

/** The commit of a branch at a URL, with its objects in the temporary repository; `undefined` without the branch. */
const fetchTip = Effect.fn('share.fetchTip')(function* (
  worktree: string,
  comparison: string,
  url: string,
  branch: string,
  options: {readonly timeoutMs?: number} = {},
) {
  const ref = `refs/heads/${branch}`;
  const git = ['-C', worktree, '--git-dir', comparison];
  const listed = yield* runCommand('git', [...git, 'ls-remote', '--quiet', '--', url, ref], options);
  const tip = Option.getOrUndefined(
    EffectArray.findFirst(EffectArray.map(lines(listed.stdout), EffectString.split('\t')), ([, name]) => name === ref),
  )?.[0];
  if (tip === undefined) return undefined;
  const flags = ['--quiet', '--no-tags', '--no-auto-gc', '--no-write-fetch-head', FETCH_NO_SUBMODULES];
  yield* runCommand('git', [...git, 'fetch', ...flags, '--', url, ref], options);
  return tip;
});

/**
 * Accepts a new remote only when its share branch contains the last known position of the old one. Then the new history
 * continues the old one, so every known position stays true, and a purge that the clone did not follow yet looks as it
 * does without a new URL. `outside` tells that a fetch can have used the new URL already. Changes nothing.
 */
const assertContinues = Effect.fn('share.assertContinues')(function* (
  {name, worktree}: {readonly name: string; readonly worktree: string},
  remote: {readonly newUrl: string; readonly oldUrl?: string | undefined; readonly outside: boolean},
) {
  const {branch, ref, remoteBranch, tip, tracking} = yield* shareBranches({worktree});
  if (branch === undefined || remoteBranch === undefined) {
    // A clone of an empty remote has no commit yet.
    if (tracking.length === 0) {
      yield* runCommand('git', ['-C', worktree, 'ls-remote', '--quiet', '--', remote.newUrl]);
      return;
    }
    return yield* ShareOperationError.make({
      message: `Shared team "${name}" has no share branch checked out in ${worktree}, so Threadnote cannot compare its new remote address. Finish or abort the Git operation there, then try again. Threadnote changed nothing.`,
    });
  }
  const comparison = yield* openComparison(worktree);
  const old =
    remote.oldUrl === undefined
      ? undefined
      : yield* fetchTip(worktree, comparison, remote.oldUrl, remoteBranch, {
          timeoutMs: OLD_REMOTE_TIMEOUT_MILLISECONDS,
        }).pipe(Effect.orElseSucceed(() => undefined));
  const known =
    old !== undefined
      ? [old]
      : ref === undefined || tip === undefined
        ? []
        : remote.outside
          ? [tip, ...lines(yield* gitRequired(worktree, ['reflog', 'show', '--format=%H', ref, '--']))]
          : [tip];
  const silent =
    old === undefined && known.length > 0
      ? `The old remote of shared team "${name}" did not answer with the share branch, so Threadnote compared the new one with the last position that this clone knows.`
      : undefined;
  const next = yield* fetchTip(worktree, comparison, remote.newUrl, remoteBranch);
  if (
    known.length > 0 &&
    (next === undefined || (yield* notContained(comparison, next, [...new Set(known)])).length > 0)
  )
    return yield* ShareOperationError.make({
      message: EffectArray.join(
        [
          `Threadnote did not accept the new remote address of shared team "${name}" and changed nothing. ${next === undefined ? `The remote there has no branch ${remoteBranch}.` : `The branch ${remoteBranch} there does not continue the history of the old remote: it is another or an older copy, or somebody rewrote it.`} A sync could lose memories or bring purged ones back.`,
          ...(silent === undefined ? [] : [silent]),
          `To move the share, copy the complete old repository into an empty one: \`git clone --mirror <old address> share.git\`, then \`git -C share.git push --mirror <new address>\`, which replaces everything there. Then run \`threadnote share set-url <new address> --team ${name}\`.`,
          `To use the new remote as it is, initialize the team again: \`threadnote share remove --team ${name}\`, then \`threadnote share init <new address> --team ${name}\`. First copy the files that only this clone has out of ${worktree}.`,
          ...(remote.outside
            ? [
                `The address in this clone was changed without \`threadnote share set-url\`. To keep the old one, run that command with it.`,
              ]
            : []),
        ],
        ' ',
      ),
    });
  if (silent !== undefined) yield* Console.warn(silent);
}, Effect.scoped);

/**
 * Before a sync or a shared write: the remote URL must be the one that the known positions belong to, or continue it.
 * A clone of an older Threadnote has no record, so its present URL becomes the known one. `oldUrl` is the URL in the
 * team settings. A shared write does not know it, so it asks only the new remote and leaves the record to the sync.
 */
export const assertShareRemote = Effect.fn('share.assertRemote')(function* (
  team: {readonly name: string; readonly worktree: string},
  oldUrl?: string,
) {
  const {recorded, url} = yield* readShareRemote(team.worktree);
  if (recorded === undefined) yield* recordUrl(team.worktree, url);
  else if (recorded !== urlHash(url)) {
    const known = oldUrl !== undefined && urlHash(oldUrl) === recorded ? oldUrl : undefined;
    yield* assertContinues(team, {newUrl: url, oldUrl: known, outside: true});
    if (oldUrl !== undefined) yield* recordUrl(team.worktree, url);
  }
});

/** For the automatic sync, which does not decide about a new remote. */
export const assertShareRemoteUnchanged = Effect.fn('share.assertRemoteUnchanged')(function* (team: {
  readonly name: string;
  readonly worktree: string;
}) {
  const {recorded, url} = yield* readShareRemote(team.worktree);
  if (recorded === undefined) yield* recordUrl(team.worktree, url);
  else if (recorded !== urlHash(url))
    return yield* ShareOperationError.make({
      message: `The remote address of shared team "${team.name}" was changed without \`threadnote share set-url\`. Run \`threadnote share sync --team ${team.name}\` to check it.`,
    });
});

/** Moves a clone to another remote URL. `teamUrl` is the URL in the team settings, and `save` writes the new one there. */
export const moveShareRemote = Effect.fn('share.moveRemote')(function* <E, R>(
  team: {readonly name: string; readonly worktree: string},
  teamUrl: string,
  newUrl: string,
  save: Effect.Effect<void, E, R>,
) {
  const {worktree} = team;
  const {recorded, url} = yield* readShareRemote(worktree);
  const known = recorded ?? urlHash(url);
  if (urlHash(newUrl) !== known)
    yield* assertContinues(team, {
      newUrl,
      oldUrl: EffectArray.findFirst([url, teamUrl], candidate => urlHash(candidate) === known).pipe(
        Option.getOrUndefined,
      ),
      outside: urlHash(url) !== known,
    });
  yield* runCommand('git', ['-C', worktree, 'remote', 'set-url', DEFAULT_GIT_REMOTE_NAME, '--', newUrl]);
  // Before the settings: as long as the record names the old URL, they must have it too, so a new try can ask there.
  yield* recordUrl(worktree, newUrl);
  yield* save;
  yield* runCommand('git', ['-C', worktree, 'fetch', FETCH_NO_SUBMODULES, DEFAULT_GIT_REMOTE_NAME]);
});
