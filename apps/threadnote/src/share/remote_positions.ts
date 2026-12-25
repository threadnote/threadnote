import {Array as EffectArray, Console, Effect, FileSystem, Option, Path, String as EffectString} from 'effect';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {runCommand, shellQuote} from '../utils.js';
import {DEFAULT_GIT_REMOTE_NAME, ShareOperationError, shownPath} from './core.js';
import {gitRequired} from './git.js';
import {assertNoPurgedText} from './purged_text.js';

const TRACKING = `refs/remotes/${DEFAULT_GIT_REMOTE_NAME}/`;
/**
 * The Git setting of a clone with the hash of the remote URL that its known positions belong to. A hash, because a URL
 * can hold a password. With another URL, the remote can be an empty or an older copy or another share, and a push would
 * bring back what a purge removed there.
 */
const REMOTE_HASH = 'threadnote.shareremotehash';
/** The old remote can be gone, so it does not get more time than this. */
const OLD_REMOTE_TIMEOUT_MILLISECONDS = 30_000;
/**
 * A fetch of the share remote:
 * - Git reads `.gitmodules` otherwise, and a damaged one, which anyone can push, stops every later fetch.
 * - To prune the branch of a remote that was created again would also remove the known positions.
 * - Git prints the names of new branches as the remote sends them.
 */
export const SHARE_FETCH = ['fetch', '--quiet', '--no-prune', '--no-recurse-submodules', DEFAULT_GIT_REMOTE_NAME];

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

/**
 * True for a branch name that a message shows as it is. The owner of the remote chooses the name, and Git allows
 * characters in it that change what a terminal shows, so a printed command never has another name.
 */
const isPlainName = (branch: string) => shownPath(branch) === branch;

const urlHash = (url: string) => sha256HexSync(url);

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
  const flags = ['--quiet', '--no-tags', '--no-auto-gc', '--no-write-fetch-head', '--no-recurse-submodules'];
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
  const known = [
    ...new Set(
      old !== undefined
        ? [old]
        : ref === undefined || tip === undefined
          ? []
          : remote.outside
            ? [tip, ...lines(yield* gitRequired(worktree, ['reflog', 'show', '--format=%H', ref, '--']))]
            : [tip],
    ),
  ];
  const silent =
    old === undefined && known.length > 0
      ? `The old remote of shared team "${name}" did not answer with the share branch, so Threadnote compared the new one with the last position that this clone knows.`
      : undefined;
  const next = yield* fetchTip(worktree, comparison, remote.newUrl, remoteBranch);
  if (known.length === 0 || (next !== undefined && (yield* notContained(comparison, next, known)).length === 0)) {
    if (silent !== undefined) yield* Console.warn(silent);
    return;
  }
  // The printed push has no force, so the new branch must be a part of what it sends.
  const source = old ?? tip;
  const isPart =
    source !== undefined &&
    (yield* notContained(comparison, source, next === undefined ? known : [...known, next])).length === 0;
  const canCopy = isPart && isPlainName(remoteBranch);
  const target = shellQuote(`refs/heads/${remoteBranch}`);
  const clone = shellQuote(worktree);
  return yield* ShareOperationError.make({
    message: EffectArray.join(
      [
        `Threadnote did not accept the new remote address of shared team "${name}" and changed nothing. ${next === undefined ? `The remote there has no branch ${shownPath(remoteBranch)}.` : `The branch ${shownPath(remoteBranch)} there does not continue the history of the old remote: ${isPart ? 'it is an older copy' : 'it has other commits'}.`} A sync could lose memories or bring purged ones back.`,
        ...(silent === undefined ? [] : [silent]),
        ...(!canCopy
          ? []
          : old === undefined
            ? [
                `This clone can have text that was purged on the old remote since its last sync. To move the share, copy the share branch from this clone: \`git -C ${clone} push <new address> ${shellQuote(`${ref}:refs/heads/${remoteBranch}`)}\`.`,
              ]
            : [
                `To move the share, copy the share branch: \`git clone --bare --single-branch --no-tags --branch ${shellQuote(remoteBranch)} <old address> share.git\`, then \`git -C share.git push <new address> ${target}\`.`,
              ]),
        ...(canCopy ? [`Then run \`threadnote share set-url <new address> --team ${name}\`.`] : []),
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
}, Effect.scoped);

/**
 * The recorded URL of a clone. The record of an older Threadnote does not exist, and then it is the one of the team
 * settings: Git can have another one already.
 */
const knownShareRemote = Effect.fn('share.knownRemote')(function* (worktree: string, teamUrl: string | undefined) {
  const {recorded, url} = yield* readShareRemote(worktree);
  const known = recorded ?? (teamUrl === undefined ? undefined : urlHash(teamUrl));
  // Without a URL there is no other remote: a push and a fetch fail there.
  const unchanged = url === '' || known === undefined || known === urlHash(url);
  if (recorded === undefined && known === urlHash(url)) yield* recordUrl(worktree, url);
  return {known, unchanged, url};
});

/**
 * Before a sync or a shared write: the remote URL must be the one that the known positions belong to, or continue it.
 * `teamUrl` is the URL in the team settings.
 */
export const assertShareRemote = Effect.fn('share.assertRemote')(function* (
  team: {readonly name: string; readonly worktree: string},
  teamUrl: string | undefined,
) {
  const {known, unchanged, url} = yield* knownShareRemote(team.worktree, teamUrl);
  if (unchanged) return;
  const oldUrl = teamUrl !== undefined && urlHash(teamUrl) === known ? teamUrl : undefined;
  yield* assertContinues(team, {newUrl: url, oldUrl, outside: true});
  if (teamUrl !== undefined) yield* recordUrl(team.worktree, url);
});

/** For the automatic sync, which does not decide about a new remote. */
export const assertShareRemoteUnchanged = Effect.fn('share.assertRemoteUnchanged')(function* (
  team: {readonly name: string; readonly worktree: string},
  teamUrl: string,
) {
  if (!(yield* knownShareRemote(team.worktree, teamUrl)).unchanged)
    return yield* ShareOperationError.make({
      message: `The remote address of shared team "${team.name}" was changed without \`threadnote share set-url\`. Run \`threadnote share sync --team ${team.name}\` to check it.`,
    });
});

/**
 * A push of `source` that only continues `tip`, the last known position of the remote branch. Without the lease, Git
 * also accepts it on a remote that went back or is empty, and that brings back what somebody removed there. `source`
 * must contain `tip`: then the push can never replace a commit of somebody else.
 */
export const leasedPush = (remoteBranch: string, tip: string, source = 'HEAD') => [
  'push',
  `--force-with-lease=refs/heads/${remoteBranch}:${tip}`,
  DEFAULT_GIT_REMOTE_NAME,
  `${source}:refs/heads/${remoteBranch}`,
];

/**
 * Stops before a file with the conflict markers of an unfinished merge goes to the team. Looks for the last marker with
 * the label that Git writes, so a text that only explains such markers passes.
 */
export const assertNoConflictMarkers = Effect.fn('share.assertNoConflictMarkers')(function* (
  worktree: string,
  base: string,
  source = 'HEAD',
) {
  const list = (args: readonly string[]) =>
    Effect.map(gitRequired(worktree, args, {accepted: [1]}), text =>
      EffectArray.filter(EffectString.split('\0')(text), Boolean),
    );
  const changed = new Set(yield* list(['diff', '--name-only', '--no-renames', '-z', base, source, '--']));
  if (changed.size === 0) return;
  const marker = '^>>>>>>> ([0-9a-f]{4,64} \\(|[0-9a-f]{40}|origin/|refs/|Stashed changes)';
  const found = yield* list(['grep', '--no-color', '--extended-regexp', '-l', '-z', '-e', marker, source, '--']);
  const file = EffectArray.findFirst(EffectArray.map(found, EffectString.slice(source.length + 1)), name =>
    changed.has(name),
  );
  if (Option.isSome(file))
    return yield* ShareOperationError.make({
      message: `${shownPath(file.value)} in ${worktree} still has the conflict markers of a merge, so Threadnote did not send it to the team. Keep the right text in this file, remove the lines that start with <<<<<<<, ======= and >>>>>>>, and run \`threadnote share sync\`. If such a line belongs in the text, put a space before it, also in your personal copy.`,
      reason: 'push-failed',
    });
});

/** The push of a shared write. Without a known position it is the first push to an empty remote. */
export const sharePushArguments = Effect.fn('share.pushArguments')(function* (worktree: string, source?: string) {
  const {branch, ref, remoteBranch, tip, tracking} = yield* shareBranches({worktree});
  if (ref === undefined && remoteBranch !== undefined && tracking.length > 0)
    return yield* ShareOperationError.make({
      message: `git push failed: the remote has other branches, but no branch ${shownPath(remoteBranch)}. ${keptWork(worktree)}`,
    });
  if (ref === undefined || remoteBranch === undefined || tip === undefined)
    return ['push', DEFAULT_GIT_REMOTE_NAME, ...(source === undefined ? [] : [`${source}:${branch ?? 'HEAD'}`])];
  // The newest position of the remote that HEAD contains, also of those that the remote does not have any more.
  const shared = yield* gitRequired(worktree, ['merge-base', '--fork-point', ref, 'HEAD'], {accepted: [1]});
  if (EffectString.trim(shared) !== tip)
    return yield* ShareOperationError.make({
      message: `git push failed: the remote has commits that this clone did not take yet, or somebody rewrote its history. ${keptWork(worktree)}`,
      reason: 'push-failed',
    });
  yield* assertNoConflictMarkers(worktree, tip, source);
  yield* assertNoPurgedText(worktree, tip, source ?? 'HEAD');
  return leasedPush(remoteBranch, tip, source);
});

export const keptWork = (worktree: string) =>
  `Your change stays in the local commits of ${worktree}. Run \`threadnote share sync\`: it follows the remote, then pushes your change if the team did not purge its text.`;

/**
 * A remote can name a default branch that does not exist, such as a bare copy of a share with another branch name. Then
 * a new clone has nothing checked out, and the only branch of the remote is the one of the share.
 */
export const checkOutOnlyBranch = Effect.fn('share.checkOutOnlyBranch')(function* (worktree: string) {
  const {head, tracking} = yield* shareBranches({worktree});
  const names = EffectArray.filter(
    EffectArray.map(tracking, entry => EffectString.slice(TRACKING.length)(entry.ref)),
    name => name !== 'HEAD',
  );
  if (head === undefined && names.length === 1)
    yield* gitRequired(worktree, ['checkout', '--quiet', '--track', `${DEFAULT_GIT_REMOTE_NAME}/${names[0]}`]);
});

/** Stops a sync whose fetch found no share branch, because Git keeps the last known position then. */
export const assertRemoteBranch = Effect.fn('share.assertRemoteBranch')(function* (
  clone: ShareClone,
  name: string,
  {ref, remoteBranch}: Effect.Success<ReturnType<typeof shareBranches>>,
) {
  if (remoteBranch === undefined) return;
  const fetched = yield* readGitFile(clone, 'FETCH_HEAD');
  if (EffectArray.some(fetched, EffectString.includes(`\tbranch '${remoteBranch}' of `))) return;
  const again = `initialize the team again: \`threadnote share remove --team ${name}\`, then \`threadnote share init <address> --team ${name}\`. First copy the files that only this clone has out of ${clone.worktree}.`;
  const push = `\`git -C ${shellQuote(clone.worktree)} push ${DEFAULT_GIT_REMOTE_NAME} ${shellQuote(`${ref ?? 'HEAD'}:refs/heads/${remoteBranch}`)}\`.`;
  const warning = 'This clone can have text that was purged there';
  if (ref === undefined)
    return yield* ShareOperationError.make({
      message: `The remote of shared team "${name}" has no branch ${shownPath(remoteBranch)}. Threadnote pushed nothing and changed no memory. ${
        fetched.length > 0
          ? `It has other branches, so ${again}`
          : isPlainName(remoteBranch)
            ? `If the repository there is new, send the first commits. ${warning}: ${push}`
            : 'Create the branch there.'
      }`,
    });
  return yield* ShareOperationError.make({
    message: EffectArray.join(
      [
        `The remote of shared team "${name}" has no branch ${shownPath(remoteBranch)} any more: somebody removed or renamed it, or created the repository again. Threadnote pushed nothing and changed no memory.`,
        `If it was renamed, ${again}`,
        `If it was removed, restore it there.`,
        ...(isPlainName(remoteBranch) ? [`You can also fill it from this clone. ${warning}: ${push}`] : []),
      ],
      ' ',
    ),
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
  const known = recorded ?? urlHash(teamUrl);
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
  yield* runCommand('git', ['-C', worktree, ...SHARE_FETCH]);
});
