import {Array as EffectArray, Console, Effect, FileSystem, Path, String as EffectString} from 'effect';
import {runBinaryCommandEffect} from '@threadnote/platform/command';
import {isShareableMemoryChange} from './conflicts.js';
import {
  type ChangedFile,
  DEFAULT_GIT_REMOTE_NAME,
  isShareFile,
  SHAREABLE_TOP_LEVEL_DIRS,
  shownPath,
  ShareOperationError,
} from './core.js';
import {
  GIT_LOG_CONFIG,
  GIT_MODE_SUBMODULE,
  GIT_RAW_CHANGES,
  GIT_SUBMODULES_AS_ENTRIES,
  GIT_TEMPORARY_HEADS,
  type GitRawChange,
  gitRequired,
  isAbsentBlob,
  listChangedFiles,
  mergeChanges,
  parseRawChanges,
  SHARE_GIT_MAX_BLOB_BYTES,
} from './git.js';
import {
  decodeSharePurgeTombstones,
  GIT_COMMIT_ID,
  MAX_SHARE_PURGE_TOMBSTONE_BYTES,
  mergeSharePurgeTombstones,
  SHARE_PURGE_TOMBSTONE_FILE,
  sharePurgeFileDigest,
  sharePurgePathHash,
  type SharePurgeTombstone,
} from './purge_tombstone.js';
import {named, recordRewrite, recordRewrittenPaths} from './purged_leftovers.js';
import {
  expireReflog,
  notContained,
  readGitFile,
  type ShareClone,
  shareBranches,
  writeGitFile,
} from './remote_positions.js';
import {shellQuote} from '../utils.js';

/**
 * Laptop sync after the remote rewrote the history of a share, which the team memory server does to purge a memory.
 * The old commits hold the purged text, so a plain rebase would push them back.
 *
 * Order, and what a crash at each point leaves:
 * 1. `prepareShareReplay` finds the local work that the remote never had. It writes the marker of the old history and,
 *    through `persist`, the pending ingest. A crash changes nothing else, and the next sync starts again.
 * 2. It moves the branch to one commit with that work, on the old base. A crash leaves a branch that holds all the
 *    kept work and still needs the replay, which the next sync does.
 * 3. The caller rebases that commit onto the remote branch. A conflict stops there, as in every other sync.
 * 4. The caller applies the changes to the store. The pending ingest of step 1 covers a crash from here on.
 * 5. `removeOldShareHistory` removes the old objects, and `removePurgedLeftovers` the text outside Git. Both run again
 *    in the next sync until they worked.
 *
 * Every Git read here must work: a failure stops the sync before it moves or pushes anything.
 */

/** In the Git directory: the commits of the old history, until their objects are gone. */
const OLD_HISTORY_MARKER = 'threadnote-share-old-history';
const REPLAY_INDEX = 'threadnote-share-replay-index';
/** More positions than this cannot pass the command line limit of Windows; `--fork-point` reads all of them. */
const MAX_UPSTREAM_POSITIONS = 256;
const RAW_OPTIONS = [...GIT_RAW_CHANGES, GIT_SUBMODULES_AS_ENTRIES];

/** What the local clone knows about the share branch and its remote. */
export interface ShareHistory {
  readonly head: string;
  readonly upstream: string;
  /** The name of the share branch on the remote. */
  readonly remoteBranch: string;
  /** The last commit of `head` that the remote branch is known to have had. */
  readonly base?: string;
  /** False when no known position of the remote branch is the base, so it can be older than the real one. */
  readonly baseKnown: boolean;
  /** True when the remote branch does not contain the base any more. */
  readonly rewritten: boolean;
  /** The commits that the remote branch had and does not have any more, as far as the clone knows. */
  readonly oldCommits: readonly string[];
  /** The newest of them. */
  readonly oldTips: readonly string[];
  /** The number of commits that the remote branch never had. */
  readonly unpushed: number;
  /** The `rev-list` arguments that select those commits. */
  readonly unpushedRange: readonly string[];
  /** The bases that the remote branch has. */
  readonly remoteBases: readonly string[];
}

const lines = (text: string | undefined) =>
  EffectArray.filter(EffectString.split('\n')(text ?? ''), line => line !== '');

/** Every change of the commits in a range, for a merge against each parent. */
const rawLog = (worktree: string, range: readonly string[]) =>
  Effect.map(
    gitRequired(worktree, [...GIT_LOG_CONFIG, 'log', '-m', ...RAW_OPTIONS, '--format=', ...range]),
    parseRawChanges,
  );

const isFileMode = (mode: string) => EffectString.startsWith('100')(mode);

const mergeBases = (worktree: string, commit: string, others: readonly string[]) =>
  Effect.map(gitRequired(worktree, ['merge-base', '--all', commit, ...others], {accepted: [1]}), lines);

/**
 * Compares the local branch with every position that the remote branch is known to have had: the reflog of the
 * remote-tracking ref, because an earlier fetch can have moved it, and `upstreamBefore`, its value before the fetch of
 * this sync. A commit in one of these positions was shared, so it is no local work. `assertShareRemote` makes
 * sure that all of them belong to one history. `undefined` without an upstream branch.
 */
export const inspectShareHistory = Effect.fn('share.inspectHistory')(function* (
  clone: ShareClone,
  upstreamBefore?: string,
) {
  const {worktree} = clone;
  const {head, ref, remoteBranch, tip: upstream} = yield* shareBranches(clone);
  if (head === undefined || ref === undefined || remoteBranch === undefined || upstream === undefined) return undefined;
  // The fork point also reads the value from before the first entry of the reflog, which is the one of the clone.
  const forkPoint = yield* gitRequired(worktree, ['merge-base', '--fork-point', ref, 'HEAD'], {accepted: [1]});
  const reflog = yield* gitRequired(worktree, [
    ...GIT_LOG_CONFIG,
    'reflog',
    'show',
    '--format=%H',
    `--max-count=${MAX_UPSTREAM_POSITIONS}`,
    ref,
    '--',
  ]);
  const positions = EffectArray.filter(
    [...new Set([upstreamBefore ?? '', EffectString.trim(forkPoint), ...lines(reflog)])],
    commit => GIT_COMMIT_ID.test(commit) && commit !== upstream,
  );
  // The usual sync: the remote has everything, so one command answers all that follows.
  if ((yield* notContained(worktree, upstream, [head, ...positions])).length === 0)
    return {
      base: head,
      baseKnown: true,
      head,
      oldCommits: [],
      oldTips: [],
      remoteBases: [head],
      remoteBranch,
      rewritten: false,
      unpushed: 0,
      unpushedRange: [head, `^${head}`],
      upstream,
    } satisfies ShareHistory;
  const bases = yield* mergeBases(worktree, head, [upstream, ...positions]);
  const gone = yield* notContained(worktree, upstream, positions);
  // The end of the old history is named too: the walk would pass it when the commit dates are wrong.
  const oldCommits =
    gone.length === 0
      ? []
      : lines(
          yield* gitRequired(worktree, [
            'rev-list',
            ...gone,
            ...EffectArray.map([upstream, ...(yield* mergeBases(worktree, upstream, gone))], commit => `^${commit}`),
          ]),
        );
  const goneBases = gone.length === 0 ? [] : yield* notContained(worktree, upstream, bases);
  const remoteBases = EffectArray.filter(bases, commit => !goneBases.includes(commit));
  const unpushedRange = [head, ...EffectArray.map([upstream, ...positions, ...bases], commit => `^${commit}`)];
  const unpushed = yield* gitRequired(worktree, ['rev-list', '--count', ...unpushedRange]);
  // A merge of the old and the new history has both as its base; the one that the remote has is the better one.
  const base = remoteBases[0] ?? bases[0];
  return {
    baseKnown: base !== undefined && (base === upstream || positions.includes(base)),
    head,
    oldCommits,
    oldTips: gone,
    remoteBases,
    remoteBranch,
    rewritten: goneBases.length > 0,
    unpushed: Number(EffectString.trim(unpushed)),
    unpushedRange,
    upstream,
    ...(base === undefined ? {} : {base}),
  } satisfies ShareHistory;
});

const RECORD_PATH = `:(top,literal)${SHARE_PURGE_TOMBSTONE_FILE}`;

/**
 * Takes the committed tombstone file again when the worktree or the index has another one, or none: only the team
 * memory server writes it, so a laptop never commits a change to it.
 */
export const restoreSharePurgeTombstones = Effect.fn('share.restorePurgeTombstones')(function* (worktree: string) {
  const changed = yield* gitRequired(worktree, [
    'status',
    '--porcelain',
    '--untracked-files=all',
    GIT_SUBMODULES_AS_ENTRIES,
    '--',
    RECORD_PATH,
  ]);
  if (changed === '') return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* gitRequired(worktree, ['reset', '--quiet', 'HEAD', '--', RECORD_PATH]);
  yield* fs.remove(path.join(worktree, SHARE_PURGE_TOMBSTONE_FILE), {force: true, recursive: true});
  if ((yield* gitRequired(worktree, ['ls-files', '--', RECORD_PATH])) !== '')
    yield* gitRequired(worktree, ['checkout', '--quiet', 'HEAD', '--', RECORD_PATH]);
});

/**
 * The tombstones in a commit, with one entry for each path; `undefined` when the file is damaged, too large or no
 * regular file. Anyone who pushes to the share can write it, so that alone does not stop a sync.
 */
const committedTombstones = Effect.fn('share.committedPurgeTombstones')(function* (worktree: string, commit: string) {
  const entry = yield* gitRequired(worktree, ['ls-tree', '-l', commit, '--', RECORD_PATH]);
  if (entry === '') return [];
  const [, blob, size] = /^100(?:644|755) blob ([0-9a-f]+) +(\d+)\t/u.exec(entry) ?? [];
  if (blob === undefined || Number(size) > MAX_SHARE_PURGE_TOMBSTONE_BYTES) return undefined;
  const entries = decodeSharePurgeTombstones(yield* gitRequired(worktree, ['cat-file', 'blob', blob]));
  return entries === undefined ? undefined : mergeSharePurgeTombstones(entries, []);
});

/** The file digests of the purged versions of a path, or `undefined` for a path without a purge. */
type PurgedVersions = (relativePath: string) => ReadonlySet<string> | undefined;

/** Reads the tombstones once and hashes each path once, because a share can have very many of both. */
export const purgedVersionsOf = (tombstones: readonly SharePurgeTombstone[]): PurgedVersions => {
  const byHash = new Map(
    EffectArray.map(tombstones, entry => [
      entry.pathHash,
      new Set(EffectArray.map(entry.versions, version => version.fileDigest)),
    ]),
  );
  const byPath = new Map<string, ReadonlySet<string> | undefined>();
  return relativePath => {
    if (byHash.size === 0) return undefined;
    if (!byPath.has(relativePath)) byPath.set(relativePath, byHash.get(sharePurgePathHash(relativePath)));
    return byPath.get(relativePath);
  };
};

/** True when a blob is one of these purged versions. */
const isPurgedBlob = Effect.fn('share.isPurgedBlob')(function* (
  worktree: string,
  versions: ReadonlySet<string>,
  object: string,
) {
  // The digest is the one of the bytes, so the content must not go through text.
  const {stdout} = yield* runBinaryCommandEffect('git', ['-C', worktree, 'cat-file', 'blob', object], {
    maxOutputBytes: SHARE_GIT_MAX_BLOB_BYTES,
  });
  return versions.has(sharePurgeFileDigest(stdout));
});

/**
 * Marks the changes that replace or delete a purged version, so the store drops that version also when a new memory
 * has its path, and no pending change keeps its text.
 */
export const markPurgedShareChanges = (worktree: string, purged: PurgedVersions, changes: readonly ChangedFile[]) =>
  Effect.forEach(
    changes,
    Effect.fnUntraced(function* (change) {
      const versions = change.previousRevision === undefined ? undefined : purged(change.relativePath);
      if (versions === undefined) return change;
      // A pending change can outlive the commit of its earlier version.
      const blob = EffectString.trim(
        yield* gitRequired(
          worktree,
          ['rev-parse', '--verify', '--quiet', `${change.previousRevision}:${change.relativePath}`],
          {accepted: [1]},
        ),
      );
      if (blob === '' || !(yield* isPurgedBlob(worktree, versions, blob))) return change;
      return {...change, previousPurged: true, previousRevision: undefined} satisfies ChangedFile;
    }),
  );

/** The paths whose local, unpushed change holds a purged version or starts from one. */
const locallyPurgedPaths = Effect.fn('share.locallyPurgedPaths')(function* (
  worktree: string,
  purged: PurgedVersions,
  changes: readonly GitRawChange[],
) {
  const paths = new Set<string>();
  const checked = new Set<string>();
  for (const change of changes) {
    const versions = purged(change.path);
    if (versions === undefined) continue;
    for (const [mode, blob] of [
      [change.oldMode, change.oldBlob],
      [change.mode, change.blob],
    ] as const) {
      const key = `${blob}\0${change.path}`;
      if (mode === GIT_MODE_SUBMODULE || isAbsentBlob(blob) || checked.has(key)) continue;
      checked.add(key);
      if (yield* isPurgedBlob(worktree, versions, blob)) paths.add(change.path);
    }
  }
  return paths;
});

/**
 * The local files, among these unpushed changes, that hold the text of a memory that was purged at another path. A drop
 * needs the path too, so they stay; the user must know.
 */
const purgedCopies = Effect.fn('share.purgedCopies')(function* (
  worktree: string,
  tombstones: readonly SharePurgeTombstone[],
  changes: readonly GitRawChange[],
) {
  if (tombstones.length === 0 || changes.length === 0) return [];
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digests = new Set(
    EffectArray.flatMap(tombstones, entry => EffectArray.map(entry.versions, version => version.fileDigest)),
  );
  const paths = new Set(
    EffectArray.map(
      EffectArray.filter(changes, change => isFileMode(change.mode)),
      change => change.path,
    ),
  );
  return yield* Effect.filter([...paths], relativePath =>
    Effect.gen(function* () {
      const file = path.join(worktree, ...EffectString.split('/')(relativePath));
      if (!(yield* isShareFile(worktree, file))) return false;
      return digests.has(sharePurgeFileDigest(yield* fs.readFile(file)));
    }).pipe(Effect.orElseSucceed(() => false)),
  );
});

/** True when `after` has a purge that `before` does not have. */
const hasNewPurge = (before: readonly SharePurgeTombstone[], after: readonly SharePurgeTombstone[]) => {
  const purgedAt = new Map(EffectArray.map(before, entry => [entry.pathHash, entry.purgedAt]));
  const versions = new Map(
    EffectArray.map(before, entry => [entry.pathHash, new Set(EffectArray.map(entry.versions, v => v.fileDigest))]),
  );
  return EffectArray.some(
    after,
    entry =>
      entry.purgedAt > (purgedAt.get(entry.pathHash) ?? Number.NEGATIVE_INFINITY) ||
      EffectArray.some(entry.versions, version => versions.get(entry.pathHash)?.has(version.fileDigest) !== true),
  );
};

/**
 * True when the remote rewrote its history for a purge: it has a tombstone that the old base did not have. Any other
 * rewrite can be a mistake of somebody, so the automatic sync leaves it to the user.
 */
export const isPurgeRewrite = Effect.fn('share.isPurgeRewrite')(function* (worktree: string, history: ShareHistory) {
  const after = yield* committedTombstones(worktree, history.upstream);
  const before = history.base === undefined ? undefined : yield* committedTombstones(worktree, history.base);
  return after !== undefined && before !== undefined && hasNewPurge(before, after);
});

/** The purges that the commits of a range recorded, also if a later commit deleted or replaced the record. */
const recordedPurges = Effect.fn('share.recordedPurges')(function* (worktree: string, range: readonly string[]) {
  const commits = yield* gitRequired(worktree, ['rev-list', '--full-history', ...range, '--', RECORD_PATH]);
  const records = yield* Effect.forEach(EffectArray.filter(EffectString.split('\n')(commits), Boolean), commit =>
    Effect.map(committedTombstones(worktree, commit), record => record ?? []),
  );
  return mergeSharePurgeTombstones(EffectArray.flatten(records), []);
});

/**
 * What following a rewrite would lose: the shared files whose newest text on the old remote branch is nowhere in the
 * new history. Nothing counts when the old commits hold a purged version, because they must go.
 */
const lostByRewrite = Effect.fn('share.lostByRewrite')(function* (
  worktree: string,
  {oldTips, upstream}: ShareHistory,
  purgedVersions: PurgedVersions,
) {
  if (oldTips.length === 0) return [];
  const old = yield* rawLog(worktree, [...oldTips, `^${upstream}`]);
  if ((yield* locallyPurgedPaths(worktree, purgedVersions, old)).size > 0) return [];
  const candidates: GitRawChange[] = [];
  for (const tip of oldTips)
    candidates.push(
      ...EffectArray.filter(
        parseRawChanges(yield* gitRequired(worktree, ['diff', ...RAW_OPTIONS, tip, upstream])),
        change =>
          isFileMode(change.oldMode) && SHAREABLE_TOP_LEVEL_DIRS.includes(EffectString.split('/')(change.path)[0]),
      ),
    );
  if (candidates.length === 0) return [];
  const known = new Set(
    EffectArray.flatMap(yield* rawLog(worktree, [upstream]), change => [change.blob, change.oldBlob]),
  );
  const lost = EffectArray.filter(candidates, change => !known.has(change.oldBlob));
  return [...new Set(EffectArray.map(lost, change => change.path))];
});

/** True when the share had a purge record that is damaged or gone, so a rewrite can be a purge. */
const lacksPurgeRecord = Effect.fn('share.lacksPurgeRecord')(function* (
  worktree: string,
  {oldTips, upstream}: ShareHistory,
  record: readonly SharePurgeTombstone[] | undefined,
) {
  if (record === undefined || record.length > 0) return record === undefined;
  return (
    (yield* gitRequired(worktree, [
      'rev-list',
      '--full-history',
      '--max-count=1',
      upstream,
      ...oldTips,
      '--',
      RECORD_PATH,
    ])) !== ''
  );
});

/**
 * Stops a sync before it follows a rewrite that no purge explains and that loses files of the team: a forced push can be
 * a mistake, and this clone can have the last copy. The user decides with `--accept-rewrite`.
 */
const refuseLoss = Effect.fn('share.refuseLoss')(function* (
  {clone, name, readOnly}: {readonly clone: ShareClone; readonly name: string; readonly readOnly?: boolean},
  {oldTips, remoteBranch, upstream}: ShareHistory,
  files: readonly string[],
  canBePurge: boolean,
) {
  const {worktree} = clone;
  const [tip = ''] = oldTips;
  // Only when the old branch continues the new one can a push without force bring the files back.
  const canRestore =
    readOnly !== true &&
    oldTips.length === 1 &&
    shownPath(remoteBranch) === remoteBranch &&
    (yield* notContained(worktree, tip, [upstream])).length === 0;
  return yield* ShareOperationError.make({
    message: EffectArray.join(
      [
        `The remote history of shared team "${name}" was rewritten without a purge record, for example by a forced push. It does not have the newest text of ${files.length} file(s): ${named(files)}. Threadnote stopped and removed nothing.`,
        canBePurge
          ? `The purge record file on the remote is damaged or gone, so this can be a purge. Do not push the old commits back. Ask the share administrator.`
          : canRestore
            ? `If it was a mistake, this command brings them back for the team: \`git -C ${shellQuote(worktree)} push ${DEFAULT_GIT_REMOTE_NAME} ${tip}:${shellQuote(`refs/heads/${remoteBranch}`)}\`.`
            : `If it was a mistake, restore them on the remote. This clone still has the old commits: ${EffectArray.join(EffectArray.take(oldTips, 3), ', ')}.`,
        `If the files must go, run \`threadnote share sync --team ${name} --accept-rewrite\`. It removes them here, and also the old commits.`,
      ],
      '\n',
    ),
  });
});

/** Writes one commit on `base` with the kept changes, without the worktree and its index. */
const commitKeptChanges = Effect.fn('share.commitKeptChanges')(function* (
  {gitDir, worktree}: ShareClone,
  base: string,
  kept: readonly GitRawChange[],
  message: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const index = {trustedGitIndexFile: path.join(gitDir, REPLAY_INDEX)};
  return yield* Effect.gen(function* () {
    yield* gitRequired(worktree, ['read-tree', base], index);
    yield* gitRequired(worktree, ['update-index', '--replace', '-z', '--index-info'], {
      ...index,
      input: EffectArray.join(
        EffectArray.map(kept, change => `${change.mode} ${change.blob}\t${change.path}\0`),
        '',
      ),
    });
    const tree = EffectString.trim(yield* gitRequired(worktree, ['write-tree'], index));
    return EffectString.trim(yield* gitRequired(worktree, ['commit-tree', tree, '-p', base, '-m', message]));
  }).pipe(Effect.ensuring(fs.remove(index.trustedGitIndexFile, {force: true}).pipe(Effect.ignore)));
});

/**
 * What a normal rebase can change in the store: the unpushed commits, and every file that differs from the remote. It is
 * listed before the rebase, so a failed read stops the sync while the next one still sees the changes. The caller takes
 * the status of each file from HEAD after the rebase: a local file is no deletion, and a colleague's edit can end up in
 * a file that a local commit renamed.
 */
const normalChanges = Effect.fn('share.normalChanges')(function* (
  worktree: string,
  {base, head, upstream}: ShareHistory,
  beforeRev: string,
) {
  // From the base, so a commit of an earlier sync that did not finish, and one by hand, reach the store too.
  const from = base ?? beforeRev;
  const committed = from === head ? [] : yield* listChangedFiles(worktree, from, head);
  return base === upstream
    ? committed
    : mergeChanges(committed, yield* listChangedFiles(worktree, beforeRev, upstream));
});

/** The regular files of a commit with their content IDs. */
const filesOf = Effect.fn('share.filesOf')(function* (worktree: string, commit: string) {
  const tree = yield* gitRequired(worktree, ['ls-tree', '-r', '-z', commit]);
  return new Map(
    EffectArray.flatMap(EffectString.split('\0')(tree), entry => {
      const [, blob, path] = /^100\d{3} blob ([0-9a-f]+)\t([^]+)$/u.exec(entry) ?? [];
      return blob === undefined || path === undefined ? [] : [[path, blob] as const];
    }),
  );
});

/**
 * Gives each change the status that HEAD has, after the rebase: Git knows the exact names, where a file system can give
 * another file for a path, through a link or with another case. `present` names files that HEAD need not have.
 * Deletions come first, so a memory whose name only changed its case finds its place free. `recased` has the deleted
 * paths of such memories.
 */
export const changesAtHead = Effect.fn('share.changesAtHead')(function* (
  worktree: string,
  changes: readonly ChangedFile[],
  present: ReadonlySet<string> = new Set(),
) {
  if (changes.length === 0) return {changes, recased: new Set<string>()};
  const files = yield* filesOf(worktree, 'HEAD');
  const folded = new Set(EffectArray.map([...files.keys()], EffectString.toLowerCase));
  const recasedAtHead = (path: string) => folded.has(EffectString.toLowerCase(path));
  const removed = EffectArray.filter(
    changes,
    change => !files.has(change.relativePath) && !present.has(change.relativePath),
  );
  // A worktree file that HEAD has with another case is that file, so the change of that name is enough.
  const existing = EffectArray.filter(
    changes,
    change =>
      files.has(change.relativePath) || (present.has(change.relativePath) && !recasedAtHead(change.relativePath)),
  );
  return {
    changes: [
      ...EffectArray.map(removed, (change): ChangedFile => ({...change, status: 'removed'})),
      ...EffectArray.map(existing, (change): ChangedFile =>
        change.status === 'removed' ? {...change, status: 'modified'} : change,
      ),
    ],
    recased: new Set(
      EffectArray.filter(
        EffectArray.map(removed, change => change.relativePath),
        recasedAtHead,
      ),
    ),
  };
});

/**
 * Stops the sync when the history says that this clone cannot follow the remote safely, before anything changed:
 * - The remote has another history without a common commit and without a new purge. That is rather another remote, and
 *   to follow it would remove every memory here.
 * - The tombstone file is damaged, and the clone does not know what the remote had.
 */
const assertSafeToFollow = Effect.fn('share.assertSafeToFollow')(function* (
  {clone, name}: {readonly clone: ShareClone; readonly name: string},
  history: ShareHistory,
  tombstones: readonly SharePurgeTombstone[] | undefined,
) {
  const {worktree} = clone;
  const stop = (message: string) =>
    ShareOperationError.make({message: `${message} Threadnote stopped and changed no memory.`});
  const unrelated = Effect.map(mergeBases(worktree, history.head, [history.upstream]), bases => bases.length === 0);
  if (history.rewritten && (yield* unrelated) && !(yield* isPurgeRewrite(worktree, history))) {
    return yield* stop(
      `The remote of shared team "${name}" has no common commit with this clone and no new purge record. Probably its address now names another repository. Look at \`git -C ${worktree} remote get-url ${DEFAULT_GIT_REMOTE_NAME}\`. Restore the repository there, or initialize the team again from it.`,
    );
  }
  if (tombstones === undefined && !history.baseKnown && history.unpushed > 0)
    return yield* stop(
      `The purge tombstone file of shared team "${name}" is damaged on the remote, and this clone does not know which of its commits the remote already had. A push could bring a purged memory back. Do not delete ${SHARE_PURGE_TOMBSTONE_FILE}: ask the share administrator to restore the current purge record from the server, then run \`threadnote share sync --team ${name}\` again.`,
    );
});

/**
 * Prepares the rebase of a sync, and lists what the store must apply after it.
 *
 * A branch is not rebased as it is when the remote branch does not contain its base any more, or when its unpushed
 * commits hold a purged version or a change of the tombstone file. The second case also covers a purge that only
 * deleted the file in a new commit, and a branch that an older Threadnote rebased onto the new history. Then the local
 * work is the difference between the base and HEAD, as one commit, without the purged versions and the tombstone file.
 *
 * `persist` gets the changes before anything moves, when the old history or a purged memory is involved. For a normal
 * sync, the rebase arguments are the usual ones and nothing is moved or persisted here.
 */
export const prepareShareReplay = Effect.fn('share.prepareReplay')(function* <E, R>(
  team: {readonly clone: ShareClone; readonly name: string; readonly readOnly?: boolean},
  history: ShareHistory,
  options: {
    /** HEAD before this sync committed anything: the version that the store has. */
    readonly beforeRev: string;
    readonly message: string;
    /** The user accepts a rewrite without a purge record that loses files of the team. */
    readonly acceptRewrite: boolean;
    readonly persist: (changes: readonly ChangedFile[]) => Effect.Effect<void, E, R>;
    readonly report: (line: string) => Effect.Effect<void>;
  },
) {
  const {clone} = team;
  const {worktree} = clone;
  const {head, upstream} = history;
  const path = yield* Path.Path;
  const readable = yield* committedTombstones(worktree, upstream);
  yield* assertSafeToFollow(team, history, readable);
  const tombstones = readable ?? [];
  const local = history.unpushed === 0 ? [] : yield* rawLog(worktree, history.unpushedRange);
  if (readable === undefined) {
    yield* Console.warn(
      `share sync: the purge tombstone file of ${worktree} cannot be read. A local change of a purged memory can stop the sync with a conflict.`,
    );
  }
  const purgedVersions = purgedVersionsOf(tombstones);
  const purged = yield* locallyPurgedPaths(worktree, purgedVersions, local);
  const replays =
    history.rewritten ||
    purged.size > 0 ||
    EffectArray.some(local, change => change.path === SHARE_PURGE_TOMBSTONE_FILE);
  const lost = yield* lostByRewrite(worktree, history, purgedVersions);
  // A rewrite also gives the commit of an earlier purge a new ID, and that purge explains nothing.
  const isPurge =
    lost.length > 0 &&
    history.base !== undefined &&
    hasNewPurge(
      yield* recordedPurges(worktree, [history.base]),
      yield* recordedPurges(worktree, [upstream, `^${history.base}`]),
    );
  const unexplained = lost.length > 0 && !options.acceptRewrite && !isPurge;
  const canBePurge = unexplained && (yield* lacksPurgeRecord(worktree, history, readable));
  if (unexplained && history.rewritten) return yield* refuseLoss(team, history, lost, canBePurge);
  // Files that only an earlier fetch brought were never in the store, so nothing stops. Their commits stay in the clone.
  const keepsOld = unexplained && !replays && !canBePurge;
  const reportCopies = (changes: readonly GitRawChange[]) =>
    Effect.flatMap(purgedCopies(worktree, tombstones, changes), copies =>
      copies.length === 0
        ? Effect.void
        : options.report(
            `${copies.length} local file(s) in shared team "${team.name}" hold the text of a memory that was purged at another path: ${named(copies)}. They stay and go to the remote. Delete them if the purge also meant them.`,
          ),
    );
  const oldCommits = new Set([
    ...(keepsOld ? [] : history.oldCommits),
    ...(replays
      ? lines(
          yield* gitRequired(worktree, [
            'rev-list',
            head,
            ...EffectArray.map([upstream, ...history.remoteBases], commit => `^${commit}`),
          ]),
        )
      : []),
  ]);
  if (oldCommits.size > 0) {
    const known = new Set(yield* readGitFile(clone, OLD_HISTORY_MARKER));
    if (EffectArray.some([...oldCommits], commit => !known.has(commit))) yield* recordRewrite(clone, upstream);
    for (const commit of known) oldCommits.add(commit);
    yield* writeGitFile(clone, OLD_HISTORY_MARKER, [...oldCommits]);
  }
  if (!replays) {
    const changes = yield* markPurgedShareChanges(
      worktree,
      purgedVersions,
      yield* normalChanges(worktree, history, options.beforeRev),
    );
    yield* recordRewrittenPaths(clone, changes);
    if (EffectArray.some(changes, change => change.previousPurged === true)) yield* options.persist(changes);
    yield* reportCopies(local);
    return {changes, rebase: ['@{u}'], tombstones};
  }

  const versionKey = (change: GitRawChange) => `${change.blob}\0${change.path}`;
  const {base} = history;
  if (base === undefined)
    return yield* ShareOperationError.make({
      message: `The local branch of shared team "${team.name}" has no common commit with the remote, and its unpushed commits hold a purged memory or a change of ${SHARE_PURGE_TOMBSTONE_FILE}. Threadnote cannot separate your work from them. Copy the files that you want to keep out of ${worktree}, then remove the team and initialize it again.${purged.size === 0 ? '' : ` Do not bring these purged memories back: ${named([...purged])}.`}`,
    });
  const net = parseRawChanges(yield* gitRequired(worktree, ['diff', ...RAW_OPTIONS, base, head]));
  // When the clone lost the position that it started from, the base is too old, and the difference also holds changes
  // of other people. The remote had those versions, so they are no local work.
  const remoteVersions = new Set(
    history.baseKnown ? [] : EffectArray.map(yield* rawLog(worktree, [upstream, `^${base}`]), versionKey),
  );
  const own = EffectArray.filter(net, change => !purged.has(change.path) && change.path !== SHARE_PURGE_TOMBSTONE_FILE);
  const kept = EffectArray.filter(own, change => !remoteVersions.has(versionKey(change)));
  const dropped = EffectArray.filter(net, change => purged.has(change.path) && !isAbsentBlob(change.blob));
  const target = kept.length === 0 ? base : yield* commitKeptChanges(clone, base, kept, options.message);

  const changed = (relativePath: string, present: boolean): ChangedFile => ({
    path: path.join(worktree, ...EffectString.split('/')(relativePath)),
    relativePath,
    status: present ? 'modified' : 'removed',
  });
  const changes = mergeChanges(
    yield* markPurgedShareChanges(
      worktree,
      purgedVersions,
      yield* listChangedFiles(worktree, options.beforeRev, upstream),
    ),
    EffectArray.map(kept, change => changed(change.path, !isAbsentBlob(change.blob))),
    yield* Effect.forEach(purged, relativePath =>
      Effect.map(
        gitRequired(worktree, ['ls-tree', upstream, '--', `:(top,literal)${relativePath}`]),
        (entry): ChangedFile => ({...changed(relativePath, isFileMode(entry)), previousPurged: true}),
      ),
    ),
  );
  yield* recordRewrittenPaths(clone, changes);
  yield* options.persist(changes);
  if (history.rewritten) {
    yield* options.report(
      `The remote history of shared team "${team.name}" was rewritten, for example to purge a memory. This clone moves to the new history and keeps ${kept.length} unpushed file change(s).`,
    );
    const mine = new Set(EffectArray.map(kept, change => change.path));
    const removed = EffectArray.filter(
      changes,
      change => change.status === 'removed' && isShareableMemoryChange(change) && !mine.has(change.relativePath),
    );
    if (removed.length > 0)
      yield* options.report(
        `The new history of shared team "${team.name}" does not have ${removed.length} memory file(s), so this sync removes them here: ${named(EffectArray.map(removed, change => change.relativePath))}.`,
      );
  }
  for (const change of dropped)
    yield* options.report(
      `Dropped the local change of ${shownPath(change.path)} in shared team "${team.name}": that memory was purged.`,
    );
  if (kept.length !== own.length)
    yield* options.report(
      `Took the remote version of ${own.length - kept.length} file(s) in shared team "${team.name}" whose local version the remote already had.`,
    );
  yield* reportCopies(kept);
  if (target !== head) yield* gitRequired(worktree, ['reset', '--quiet', '--keep', target]);
  return {changes, rebase: ['--onto', upstream, base], tombstones};
});

/** The refs and stashes, other than the share branch, that still hold a commit of the old history. */
const oldHistoryHolders = Effect.fn('share.oldHistoryHolders')(function* (
  worktree: string,
  own: readonly string[],
  old: ReadonlySet<string>,
) {
  const refs = lines(
    yield* gitRequired(worktree, ['for-each-ref', '--format=%(objectname) %(refname)', '--no-merged=@{u}']),
  );
  const stashes = lines(yield* gitRequired(worktree, [...GIT_LOG_CONFIG, 'stash', 'list', '--format=%H %gd']));
  const holders: string[] = [];
  for (const entry of [...refs, ...stashes]) {
    const [commit = '', name = ''] = EffectString.split(' ')(entry);
    if (name === 'refs/stash' || own.includes(name)) continue;
    const held = lines(yield* gitRequired(worktree, ['rev-list', commit, '^@{u}', '--']));
    if (EffectArray.some(held, candidate => old.has(candidate))) holders.push(name);
  }
  return holders;
});

/** True when the clone still has a commit of the old history that the remote branch does not have again. */
const hasOldCommit = Effect.fn('share.hasOldCommit')(function* (
  worktree: string,
  upstream: string,
  old: ReadonlySet<string>,
) {
  const input = (commits: readonly string[]) => ({input: `${EffectArray.join(commits, '\n')}\n`});
  const objects = yield* gitRequired(
    worktree,
    ['cat-file', '--batch-check=%(objectname) %(objecttype)'],
    input([...old]),
  );
  const present = EffectArray.flatMap(lines(objects), line =>
    EffectString.endsWith(' commit')(line) ? [EffectString.split(' ')(line)[0]] : [],
  );
  if (present.length === 0) return false;
  const newest = lines(
    yield* gitRequired(
      worktree,
      ['rev-list', `--max-count=${MAX_UPSTREAM_POSITIONS}`, '--stdin'],
      input([...present, `^${upstream}`]),
    ),
  );
  return (yield* notContained(worktree, upstream, newest)).length > 0;
});

/**
 * Removes the old history from the clone after a rewrite: the reflogs of the share branch and its remote, the
 * temporary heads, and then every unreachable object. The branches, tags and stashes of the user stay; the returned
 * lines name what still holds the old history. Does nothing without the marker, which stays until this worked.
 */
export const removeOldShareHistory = Effect.fn('share.removeOldHistory')(function* (team: {
  readonly clone: ShareClone;
  readonly name: string;
}) {
  const {clone} = team;
  const {gitDir, worktree} = clone;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const remove = Effect.gen(function* () {
    const old = new Set(yield* readGitFile(clone, OLD_HISTORY_MARKER));
    if (old.size === 0) return [];
    const {branch, ref, tip, tracking} = yield* shareBranches(clone);
    if (branch === undefined || ref === undefined || tip === undefined)
      return yield* ShareOperationError.make({message: 'The share branch has no upstream branch.'});
    const holders = yield* oldHistoryHolders(
      worktree,
      [branch, ref, `refs/remotes/${DEFAULT_GIT_REMOTE_NAME}/HEAD`],
      old,
    );
    for (const name of GIT_TEMPORARY_HEADS) yield* fs.remove(path.join(gitDir, name), {force: true});
    // Not `--all`: the stash is a reflog, and the other branches are the user's own.
    for (const name of ['HEAD', branch, ...EffectArray.map(tracking, entry => entry.ref)])
      yield* expireReflog(worktree, name);
    yield* gitRequired(worktree, ['-c', 'gc.bigPackThreshold=0', 'gc', '--quiet', '--prune=now']);
    const others = holders.length === 0 && (yield* hasOldCommit(worktree, tip, old));
    const resolutions = path.join(gitDir, 'rr-cache');
    const recorded = (yield* fs.exists(resolutions)) && (yield* fs.readDirectory(resolutions)).length > 0;
    yield* fs.remove(path.join(gitDir, OLD_HISTORY_MARKER));
    return [
      ...(holders.length === 0
        ? []
        : [
            `The old history of shared team "${team.name}" stays in this clone, because these references still hold it: ${named(holders)}. Delete them in ${worktree} when you do not need them.`,
          ]),
      ...(others
        ? [
            `The old history of shared team "${team.name}" stays in this clone, because a linked worktree or the reflog of another branch still holds it. Look at \`git -C ${worktree} worktree list\` and \`git -C ${worktree} reflog show --all\`.`,
          ]
        : []),
      ...(recorded
        ? [
            `Git recorded conflict resolutions in ${resolutions}, which can hold text of the old history. Delete that directory when you do not need it.`,
          ]
        : []),
    ];
  });
  return yield* remove.pipe(
    Effect.catch(error =>
      Effect.succeed([
        `Could not remove the old history of shared team "${team.name}" from this clone; the next sync tries again. ${error instanceof Error ? error.message : String(error)}`,
      ]),
    ),
  );
});
