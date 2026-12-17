import {Array as EffectArray, Console, Effect, FileSystem, Order, Path, String as EffectString} from 'effect';
import {runBinaryCommandEffect} from '@threadnote/platform/command';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {isShareableMemoryChange} from './conflicts.js';
import {
  type ChangedFile,
  DEFAULT_GIT_REMOTE_NAME,
  isShareFile,
  SHAREABLE_MEMORY_KIND_DIRS,
  ShareOperationError,
} from './core.js';
import {
  GIT_LOG_CONFIG,
  GIT_RAW_CHANGES,
  GIT_SUBMODULES_AS_ENTRIES,
  GIT_TEMPORARY_HEADS,
  gitRequired,
  listChangedFiles,
  mergeChanges,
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
import {named} from './purged_leftovers.js';
import {
  acceptEarlierPositions,
  expireReflog,
  moveEarlierPositions,
  readGitFile,
  readRemotePositions,
  type RemoteRecord,
  type ShareClone,
  shareBranches,
  writeGitFile,
} from './remote_positions.js';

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
const ABSENT_BLOB = /^0+$/u;
/** A file change of `GIT_RAW_CHANGES`: the modes, the blobs and the path, old before new. */
const RAW_CHANGE = /:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [A-Z]\d*\0([^\0]+)\0/gu;
const RAW_OPTIONS = [...GIT_RAW_CHANGES, GIT_SUBMODULES_AS_ENTRIES];

const GIT_MODE_SUBMODULE = '160000';

interface RawChange {
  readonly mode: string;
  readonly oldMode: string;
  readonly blob: string;
  readonly oldBlob: string;
  readonly path: string;
}

/** What the local clone knows about the share branch and its remote. */
export interface ShareHistory {
  /** The remote-tracking ref of the share branch. */
  readonly ref: string;
  readonly head: string;
  readonly upstream: string;
  /** The last commit of `head` that the remote branch is known to have had. */
  readonly base?: string;
  /** False when no known position of the remote branch is the base, so it can be older than the real one. */
  readonly baseKnown: boolean;
  /** True when the remote branch does not contain the base any more. */
  readonly rewritten: boolean;
  /** The commits that the remote branch had and does not have any more, as far as the clone knows. */
  readonly oldCommits: readonly string[];
  /** The number of commits that the remote branch never had. */
  readonly unpushed: number;
  /** The `rev-list` arguments that select those commits. */
  readonly unpushedRange: readonly string[];
  /** The bases that the remote branch has. */
  readonly remoteBases: readonly string[];
  /** The positions that the remotes at earlier URLs had. */
  readonly remote: RemoteRecord;
}

const lines = (text: string | undefined) =>
  EffectArray.filter(EffectString.split('\n')(text ?? ''), line => line !== '');

const rawChanges = (text: string) =>
  EffectArray.map(
    [...EffectString.matchAll(RAW_CHANGE)(text)],
    ([, oldMode = '', mode = '', oldBlob = '', blob = '', path = '']): RawChange => ({
      blob,
      mode,
      oldBlob,
      oldMode,
      path,
    }),
  );

const isFileMode = (mode: string) => EffectString.startsWith('100')(mode);

/**
 * The newest of these commits that `commit` does not contain. Unlike `rev-list ^commit`, this does not trust the commit
 * dates: with wrong ones, that command also lists commits that `commit` contains.
 */
const notContained = (worktree: string, commit: string, others: readonly string[]) =>
  others.length === 0
    ? Effect.succeed([])
    : Effect.map(gitRequired(worktree, ['merge-base', '--independent', commit, ...others]), text =>
        EffectArray.filter(lines(text), line => line !== commit),
      );
const mergeBases = (worktree: string, commit: string, others: readonly string[]) =>
  Effect.map(gitRequired(worktree, ['merge-base', '--all', commit, ...others], {accepted: [1]}), lines);

/**
 * Compares the local branch with every position that the remote branch is known to have had: the reflog of the
 * remote-tracking ref, because an earlier fetch can have moved it, and `upstreamBefore`, its value before the fetch of
 * this sync. A commit in one of these positions was shared, so it is no local work. A position of another remote URL
 * does not count. `undefined` without an upstream branch.
 */
export const inspectShareHistory = Effect.fn('share.inspectHistory')(function* (
  clone: ShareClone,
  upstreamBefore?: string,
) {
  const {worktree} = clone;
  const {head, ref, tip: upstream} = yield* shareBranches(clone);
  if (head === undefined || ref === undefined || upstream === undefined) return undefined;
  const remote = yield* readRemotePositions(clone);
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
    commit =>
      GIT_COMMIT_ID.test(commit) &&
      commit !== upstream &&
      !EffectArray.some(remote.waiting, entry => entry.ref === ref && entry.commit === commit),
  );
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
    ref,
    remote,
    remoteBases,
    rewritten: goneBases.length > 0,
    unpushed: Number(EffectString.trim(unpushed)),
    unpushedRange,
    upstream,
    ...(base === undefined ? {} : {base}),
  } satisfies ShareHistory;
});

/**
 * Takes the committed tombstone file again when the worktree or the index has another one, or none: only the team
 * memory server writes it, so a laptop never commits a change to it.
 */
export const restoreSharePurgeTombstones = Effect.fn('share.restorePurgeTombstones')(function* (worktree: string) {
  const file = `:(top,literal)${SHARE_PURGE_TOMBSTONE_FILE}`;
  const changed = yield* gitRequired(worktree, [
    'status',
    '--porcelain',
    '--untracked-files=all',
    GIT_SUBMODULES_AS_ENTRIES,
    '--',
    file,
  ]);
  if (changed === '') return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* gitRequired(worktree, ['reset', '--quiet', 'HEAD', '--', file]);
  yield* fs.remove(path.join(worktree, SHARE_PURGE_TOMBSTONE_FILE), {force: true, recursive: true});
  if ((yield* gitRequired(worktree, ['ls-files', '--', file])) !== '')
    yield* gitRequired(worktree, ['checkout', '--quiet', 'HEAD', '--', file]);
});

/**
 * The tombstones in a commit, with one entry for each path; `undefined` when the file is damaged, too large or no
 * regular file. Anyone who pushes to the share can write it, so that alone does not stop a sync.
 */
const committedTombstones = Effect.fn('share.committedPurgeTombstones')(function* (worktree: string, commit: string) {
  const entry = yield* gitRequired(worktree, [
    'ls-tree',
    '-l',
    commit,
    '--',
    `:(top,literal)${SHARE_PURGE_TOMBSTONE_FILE}`,
  ]);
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
  changes: readonly RawChange[],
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
      if (mode === GIT_MODE_SUBMODULE || ABSENT_BLOB.test(blob) || checked.has(key)) continue;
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
  changes: readonly RawChange[],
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

/**
 * True when the remote rewrote its history for a purge: it has a tombstone that the old base did not have. Any other
 * rewrite can be a mistake of somebody, so the automatic sync leaves it to the user.
 */
export const isPurgeRewrite = Effect.fn('share.isPurgeRewrite')(function* (worktree: string, history: ShareHistory) {
  const after = yield* committedTombstones(worktree, history.upstream);
  const before = history.base === undefined ? undefined : yield* committedTombstones(worktree, history.base);
  if (after === undefined || before === undefined) return false;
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
});

/** Writes one commit on `base` with the kept changes, without the worktree and its index. */
const commitKeptChanges = Effect.fn('share.commitKeptChanges')(function* (
  {gitDir, worktree}: ShareClone,
  base: string,
  kept: readonly RawChange[],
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
 * What a normal rebase can change in the store: the commit that this sync made, and every file that differs from the
 * remote. It is listed before the rebase, so a failed read stops the sync while the next one still sees the changes.
 * The caller takes the status of each file from HEAD after the rebase: a local file is no deletion, and a colleague's
 * edit can end up in a file that a local commit renamed.
 */
const normalChanges = Effect.fn('share.normalChanges')(function* (
  worktree: string,
  {base, head, upstream}: ShareHistory,
  beforeRev: string,
) {
  const committed = beforeRev === head ? [] : yield* listChangedFiles(worktree, beforeRev, head);
  return base === upstream
    ? committed
    : mergeChanges(committed, yield* listChangedFiles(worktree, beforeRev, upstream));
});

/** The regular files of a commit with their content IDs, for the paths below these directories. */
const filesOf = Effect.fn('share.filesOf')(function* (
  worktree: string,
  commit: string,
  directories: readonly string[] = [],
) {
  const tree = yield* gitRequired(worktree, ['ls-tree', '-r', '-z', commit, '--', ...directories]);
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

/** A file version in a list of changes. */
const versionKey = (change: RawChange) => `${change.blob}\0${change.path}`;

/**
 * The file versions that a push would bring to the remote, that a remote at an earlier URL had, and that this one lacks
 * without a purge record for them. One of them can be a purged memory whose record is not complete. The own commits of
 * the user, which no remote had, do not count. That is also so for a push to a wrong URL, when the clone is back at a
 * URL that lost nothing without a record.
 */
const unprovenVersions = Effect.fn('share.unprovenVersions')(function* (
  worktree: string,
  {head, ref, remote, unpushedRange, upstream}: ShareHistory,
  tombstones: readonly SharePurgeTombstone[],
) {
  const all = [...remote.earlier, ...remote.known];
  const objects = yield* gitRequired(worktree, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], {
    input: EffectArray.join(
      EffectArray.flatMap(all, ({commit, fetched}) => [`${commit}\n`, `${fetched}\n`]),
      '',
    ),
  });
  const here = new Set(
    EffectArray.map(
      EffectArray.filter(lines(objects), EffectString.endsWith(' commit')),
      line => EffectString.split(' ')(line)[0],
    ),
  );
  const bases = yield* mergeBases(worktree, head, [upstream]);
  if (bases.length === 0) {
    // A purge of the first commit leaves no common commit, but the other memories are the same. Without one, the remote
    // is another share, and `share set-url` merges the memories of both.
    const mine = yield* filesOf(worktree, head, SHAREABLE_MEMORY_KIND_DIRS);
    const theirs = yield* filesOf(worktree, upstream, SHAREABLE_MEMORY_KIND_DIRS);
    if (!EffectArray.some([...theirs], ([path, blob]) => mine.get(path) === blob)) return [];
  }
  const log = [...GIT_LOG_CONFIG, 'log', '-m', ...RAW_OPTIONS, '--format='];
  const versionsFrom = Effect.fnUntraced(function* (positions: readonly string[]) {
    // Without one of the positions, each commit can be one that a remote had.
    const shared = EffectArray.every(positions, commit => here.has(commit))
      ? yield* mergeBases(worktree, head, positions)
      : [head];
    const lacking = yield* notContained(worktree, upstream, shared);
    if (lacking.length === 0) return [];
    const changes = rawChanges(yield* gitRequired(worktree, [...log, ...lacking, ...unpushedRange.slice(1)]));
    const purged = yield* locallyPurgedPaths(worktree, purgedVersionsOf(tombstones), changes);
    const onRemote = new Set(
      EffectArray.map(
        rawChanges(yield* gitRequired(worktree, [...log, upstream, ...EffectArray.map(bases, base => `^${base}`)])),
        versionKey,
      ),
    );
    return EffectArray.filter(
      [...new Map(EffectArray.map(changes, change => [versionKey(change), change])).values()],
      change =>
        !ABSENT_BLOB.test(change.blob) &&
        change.path !== SHARE_PURGE_TOMBSTONE_FILE &&
        !purged.has(change.path) &&
        !onRemote.has(versionKey(change)),
    );
  });
  const own = EffectArray.filter(all, entry => entry.url === remote.url && entry.ref === ref);
  const back = own.length > 0 && (yield* versionsFrom(EffectArray.map(own, entry => entry.commit))).length === 0;
  return yield* versionsFrom(EffectArray.map(all, entry => (back ? entry.fetched : entry.commit)));
});

/**
 * Stops the sync when the history says that this clone cannot follow the remote safely, before anything changed:
 * - The remote has another history without a common commit and without a new purge. That is rather another remote, and
 *   to follow it would remove every memory here.
 * - The tombstone file is damaged, and the clone does not know what the remote had.
 * - After a change of the URL, a push would add `unprovenVersions`. `approval` is the digest of exactly that list; only
 *   the user can give it, in a manual sync.
 */
const assertSafeToFollow = Effect.fn('share.assertSafeToFollow')(function* (
  {clone, name}: {readonly clone: ShareClone; readonly name: string},
  history: ShareHistory,
  tombstones: readonly SharePurgeTombstone[] | undefined,
  approval: string | undefined,
) {
  const {worktree} = clone;
  const stop = (message: string) =>
    ShareOperationError.make({message: `${message} Threadnote stopped and changed no memory.`});
  const restore = `ask the share administrator to restore the current purge record from the server, then run \`threadnote share sync --team ${name}\` again.`;
  const unrelated = Effect.map(mergeBases(worktree, history.head, [history.upstream]), bases => bases.length === 0);
  if (history.rewritten && (yield* unrelated) && !(yield* isPurgeRewrite(worktree, history))) {
    const address = `\`threadnote share set-url <address> --team ${name}\``;
    return yield* stop(
      `The remote of shared team "${name}" has no common commit with this clone and no new purge record. Probably its address now names another remote. Look at \`git -C ${worktree} remote get-url ${DEFAULT_GIT_REMOTE_NAME}\`. If the address is wrong, set the right one with ${address}. If the share moved to this remote, run the same command with this address: then the next sync adds your memories to it and removes none.`,
    );
  }
  if (tombstones === undefined && !history.baseKnown && history.unpushed > 0)
    return yield* stop(
      `The purge tombstone file of shared team "${name}" is damaged on the remote, and this clone does not know which of its commits the remote already had, for example after a change of the remote URL. A push could bring a purged memory back. Do not delete ${SHARE_PURGE_TOMBSTONE_FILE}: ${restore}`,
    );
  if (history.remote.earlier.length === 0) return;
  const unproven = history.unpushed === 0 ? [] : yield* unprovenVersions(worktree, history, tombstones ?? []);
  if (unproven.length > 0) {
    const digest = sha256HexSync(
      EffectArray.join(EffectArray.sort(EffectArray.map(unproven, versionKey), Order.String), '\n'),
    );
    const paths = [...new Set(EffectArray.map(unproven, change => change.path))];
    if (approval !== digest)
      return yield* stop(
        `A sync of shared team "${name}" would add ${unproven.length} version(s) of ${paths.length} file(s) that the remote at an earlier address had, that this remote lacks, and that no purge record names: ${named(paths)}. This remote can be behind, or somebody purged one of these memories and its purge record is not complete. If one was purged, ${restore} If all of them belong on this remote, run \`threadnote share sync --team ${name} --approval ${digest}\`.`,
      );
  }
  yield* acceptEarlierPositions(clone);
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
  team: {readonly clone: ShareClone; readonly name: string},
  history: ShareHistory,
  options: {
    readonly approval?: string | undefined;
    /** HEAD before this sync committed anything: the version that the store has. */
    readonly beforeRev: string;
    readonly message: string;
    readonly persist: (changes: readonly ChangedFile[]) => Effect.Effect<void, E, R>;
    readonly report: (line: string) => Effect.Effect<void>;
  },
) {
  const {clone} = team;
  const {worktree} = clone;
  const {head, upstream} = history;
  const path = yield* Path.Path;
  const readable = yield* committedTombstones(worktree, upstream);
  yield* assertSafeToFollow(team, history, readable, options.approval);
  const tombstones = readable ?? [];
  const local =
    history.unpushed === 0
      ? []
      : rawChanges(
          yield* gitRequired(worktree, [
            ...GIT_LOG_CONFIG,
            'log',
            '-m',
            ...RAW_OPTIONS,
            '--format=',
            ...history.unpushedRange,
          ]),
        );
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
  const reportCopies = (changes: readonly RawChange[]) =>
    Effect.flatMap(purgedCopies(worktree, tombstones, changes), copies =>
      copies.length === 0
        ? Effect.void
        : options.report(
            `${copies.length} local file(s) in shared team "${team.name}" hold the text of a memory that was purged at another path: ${named(copies)}. They stay and go to the remote. Delete them if the purge also meant them.`,
          ),
    );
  const oldCommits = new Set([
    ...history.oldCommits,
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
    for (const commit of yield* readGitFile(clone, OLD_HISTORY_MARKER)) oldCommits.add(commit);
    yield* writeGitFile(clone, OLD_HISTORY_MARKER, [...oldCommits]);
  }
  if (!replays) {
    const changes = yield* markPurgedShareChanges(
      worktree,
      purgedVersions,
      yield* normalChanges(worktree, history, options.beforeRev),
    );
    if (EffectArray.some(changes, change => change.previousPurged === true)) yield* options.persist(changes);
    yield* reportCopies(local);
    return {changes, rebase: ['@{u}'], tombstones};
  }

  const {base} = history;
  if (base === undefined)
    return yield* ShareOperationError.make({
      message: `The local branch of shared team "${team.name}" has no common commit with the remote, and its unpushed commits hold a purged memory or a change of ${SHARE_PURGE_TOMBSTONE_FILE}. Threadnote cannot separate your work from them. Copy the files that you want to keep out of ${worktree}, then remove the team and initialize it again.${purged.size === 0 ? '' : ` Do not bring these purged memories back: ${named([...purged])}.`}`,
    });
  const net = rawChanges(yield* gitRequired(worktree, ['diff', ...RAW_OPTIONS, base, head]));
  // When the clone lost the position that it started from, the base is too old, and the difference also holds changes
  // of other people. The remote had those versions, so they are no local work.
  const remoteVersions = new Set(
    history.baseKnown
      ? []
      : EffectArray.map(
          rawChanges(
            yield* gitRequired(worktree, [
              ...GIT_LOG_CONFIG,
              'log',
              '-m',
              ...RAW_OPTIONS,
              '--format=',
              upstream,
              `^${base}`,
            ]),
          ),
          versionKey,
        ),
  );
  const own = EffectArray.filter(net, change => !purged.has(change.path) && change.path !== SHARE_PURGE_TOMBSTONE_FILE);
  const kept = EffectArray.filter(own, change => !remoteVersions.has(versionKey(change)));
  const dropped = EffectArray.filter(net, change => purged.has(change.path) && !ABSENT_BLOB.test(change.blob));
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
    EffectArray.map(kept, change => changed(change.path, !ABSENT_BLOB.test(change.blob))),
    yield* Effect.forEach(purged, relativePath =>
      Effect.map(
        gitRequired(worktree, ['ls-tree', upstream, '--', `:(top,literal)${relativePath}`]),
        (entry): ChangedFile => ({...changed(relativePath, isFileMode(entry)), previousPurged: true}),
      ),
    ),
  );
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
      `Dropped the local change of ${change.path} in shared team "${team.name}": that memory was purged.`,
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
    yield* moveEarlierPositions(clone, old, tip);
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
