import {Array as EffectArray, Console, Effect, FileSystem, Option, Path, String as EffectString} from 'effect';
import {runBinaryCommandEffect} from '@threadnote/platform/command';
import {isShareableMemoryChange} from './conflicts.js';
import {type ChangedFile, ShareOperationError} from './core.js';
import {
  GIT_LOG_CONFIG,
  GIT_RAW_CHANGES,
  GIT_SUBMODULES_AS_ENTRIES,
  GIT_TEMPORARY_HEADS,
  gitRequired,
  listChangedFiles,
  mergeChanges,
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
import {recordPurgedPaths} from './purged_leftovers.js';
import {expireReflog, foreignSharePositions, gitPath, shareUpstream} from './remote_positions.js';

/**
 * Laptop sync after the remote rewrote the history of a share, which the team memory server does to purge a memory.
 * The old commits hold the purged text, so a plain rebase would push them back.
 *
 * Order, and what a crash at each point leaves:
 * 1. `prepareShareReplay` finds the local work that the remote never had. It writes the marker of the old history, the
 *    purged paths and, through `persist`, the pending ingest. A crash changes nothing else, and the next sync starts
 *    again.
 * 2. It moves the branch to one commit with that work, on the old base. A crash leaves a branch that holds all the
 *    kept work and still needs the replay, which the next sync does.
 * 3. The caller rebases that commit onto the remote branch. A conflict stops there, as in every other sync.
 * 4. The caller applies the changes to the store. The pending ingest of step 1 covers a crash from here on.
 * 5. `removeOldShareHistory` removes the old objects, and `removePurgedLeftovers` the text outside Git. The records of
 *    step 1 stay until that worked.
 *
 * Every Git read here must work: a failure stops the sync before it moves or pushes anything.
 */

/** In the Git directory: the commits of the old history, until their objects are gone. */
const OLD_HISTORY_MARKER = 'threadnote-share-old-history';
const REPLAY_INDEX = 'threadnote-share-replay-index';
/** More positions than this cannot pass the command line limit of Windows; `--fork-point` reads all of them. */
const MAX_UPSTREAM_POSITIONS = 256;
/** The most names in one line of the report. */
const MAX_REPORTED_NAMES = 20;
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
 * Compares the local branch with every position that the remote branch is known to have had: the reflog of the
 * remote-tracking ref, because an earlier fetch can have moved it, and `upstreamBefore`, its value before the fetch of
 * this sync. A commit in one of these positions was shared, so it is no local work. A position of another remote URL
 * does not count. `undefined` without an upstream branch.
 */
export const inspectShareHistory = Effect.fn('share.inspectHistory')(function* (
  worktree: string,
  upstreamBefore?: string,
) {
  const {ref, tip: upstream} = yield* shareUpstream(worktree);
  if (ref === undefined || upstream === undefined) return undefined;
  const head = EffectString.trim(yield* gitRequired(worktree, ['rev-parse', '--verify', 'HEAD^{commit}']));
  const foreign = yield* foreignSharePositions(worktree);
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
    commit => GIT_COMMIT_ID.test(commit) && !foreign.includes(commit),
  );
  const bases = lines(
    yield* gitRequired(worktree, ['merge-base', '--all', 'HEAD', upstream, ...positions], {accepted: [1]}),
  );
  const oldCommits =
    positions.length === 0 ? [] : lines(yield* gitRequired(worktree, ['rev-list', ...positions, `^${upstream}`]));
  const old = new Set(oldCommits);
  const unpushedRange = [head, `^${upstream}`, ...EffectArray.map(positions, commit => `^${commit}`)];
  const unpushed = yield* gitRequired(worktree, ['rev-list', '--count', ...unpushedRange]);
  // A merge of the old and the new history has both as its base; the one that the remote has is the better one.
  const base = Option.getOrElse(
    EffectArray.findFirst(bases, commit => !old.has(commit)),
    () => bases[0],
  );
  return {
    baseKnown: base !== undefined && (base === upstream || positions.includes(base)),
    head,
    oldCommits,
    rewritten: EffectArray.some(bases, commit => old.has(commit)),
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
const purgedVersionsOf = (tombstones: readonly SharePurgeTombstone[]): PurgedVersions => {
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
    maxOutputBytes: 0,
  });
  return versions.has(sharePurgeFileDigest(stdout));
});

/**
 * Marks the changes that replace or delete a purged version, so the store drops that version also when a new memory
 * has its path, and no pending change keeps its text.
 */
const markPurgedShareChanges = (worktree: string, purged: PurgedVersions, changes: readonly ChangedFile[]) =>
  Effect.forEach(changes, change => {
    const versions = change.previousRevision === undefined ? undefined : purged(change.relativePath);
    return versions === undefined
      ? Effect.succeed(change)
      : Effect.map(
          isPurgedBlob(worktree, versions, `${change.previousRevision}:${change.relativePath}`),
          (matches): ChangedFile => (matches ? {...change, previousPurged: true, previousRevision: undefined} : change),
        );
  });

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
    fs.readFile(path.join(worktree, ...EffectString.split('/')(relativePath))).pipe(
      Effect.map(content => digests.has(sharePurgeFileDigest(content))),
      Effect.orElseSucceed(() => false),
    ),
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
  worktree: string,
  base: string,
  kept: readonly RawChange[],
  message: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const index = {trustedGitIndexFile: yield* gitPath(worktree, REPLAY_INDEX)};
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

/** A bounded list of names. */
const named = (names: readonly string[]) =>
  `${EffectArray.join(EffectArray.take(names, MAX_REPORTED_NAMES), ', ')}${names.length > MAX_REPORTED_NAMES ? ` and ${names.length - MAX_REPORTED_NAMES} more` : ''}`;

/**
 * What a normal rebase brings to the store: the files that the remote changed since the base, and the commit that this
 * sync made. It is listed before the rebase, so a failed read stops the sync while the next one still sees the changes.
 */
const normalChanges = Effect.fn('share.normalChanges')(function* (
  worktree: string,
  {base, head, upstream}: ShareHistory,
  beforeRev: string,
) {
  const committed = beforeRev === head ? [] : yield* listChangedFiles(worktree, beforeRev, head);
  if (base === upstream) return committed;
  const pulled = yield* listChangedFiles(worktree, beforeRev, upstream);
  if (base === undefined || base === beforeRev) return mergeChanges(committed, pulled);
  // The remote does not have the unpushed files, which is no deletion.
  const remote = new Set(
    EffectArray.map(yield* listChangedFiles(worktree, base, upstream), change => change.relativePath),
  );
  return mergeChanges(
    committed,
    EffectArray.filter(pulled, change => remote.has(change.relativePath)),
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
  team: {readonly name: string; readonly worktree: string},
  history: ShareHistory,
  options: {
    /** HEAD before this sync committed anything: the version that the store has. */
    readonly beforeRev: string;
    readonly message: string;
    readonly persist: (changes: readonly ChangedFile[]) => Effect.Effect<void, E, R>;
    readonly report: (line: string) => Effect.Effect<void>;
  },
) {
  const {worktree} = team;
  const {head, upstream} = history;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const readable = yield* committedTombstones(worktree, upstream);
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
    if (!history.baseKnown && history.unpushed > 0)
      return yield* ShareOperationError.make({
        message: `The purge tombstone file of shared team "${team.name}" cannot be read, and this clone does not know which of its commits the remote already had, for example after a change of the remote URL. Threadnote stopped, so it does not push a purged memory back. Repair or remove ${SHARE_PURGE_TOMBSTONE_FILE} on the remote, then run \`threadnote share sync\` again.`,
      });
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
    ...(replays ? lines(yield* gitRequired(worktree, ['rev-list', head, `^${upstream}`])) : []),
  ]);
  if (oldCommits.size > 0) {
    const marker = yield* gitPath(worktree, OLD_HISTORY_MARKER);
    for (const commit of (yield* fs.exists(marker)) ? lines(yield* fs.readFileString(marker)) : [])
      oldCommits.add(commit);
    yield* fs.writeFileString(marker, `${EffectArray.join([...oldCommits], '\n')}\n`);
  }
  const persist = (changes: readonly ChangedFile[]) =>
    Effect.andThen(
      recordPurgedPaths(
        worktree,
        EffectArray.map(
          EffectArray.filter(changes, change => change.previousPurged === true),
          change => change.relativePath,
        ),
      ),
      options.persist(changes),
    );
  if (!replays) {
    const changes = yield* markPurgedShareChanges(
      worktree,
      purgedVersions,
      yield* normalChanges(worktree, history, options.beforeRev),
    );
    if (EffectArray.some(changes, change => change.previousPurged === true)) yield* persist(changes);
    yield* reportCopies(local);
    return {changes, rebase: ['@{u}'], tombstones};
  }

  const {base} = history;
  if (base === undefined)
    return yield* ShareOperationError.make({
      message: `The local branch of shared team "${team.name}" has no common commit with the remote, and its unpushed commits hold a purged memory or a change of ${SHARE_PURGE_TOMBSTONE_FILE}. Threadnote cannot separate your work from them. Copy the files that you want to keep out of ${worktree}, then remove the team and initialize it again.`,
    });
  const net = rawChanges(yield* gitRequired(worktree, ['diff', ...RAW_OPTIONS, base, head]));
  // When the clone lost the position that it started from, the base is too old, and the difference also holds changes
  // of other people. The remote had those versions, so they are no local work.
  const versionKey = (change: RawChange) => `${change.blob}\0${change.path}`;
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
  const target = kept.length === 0 ? base : yield* commitKeptChanges(worktree, base, kept, options.message);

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
  yield* persist(changes);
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
const hasOldCommit = Effect.fn('share.hasOldCommit')(function* (worktree: string, old: ReadonlySet<string>) {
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
  return (
    (yield* gitRequired(
      worktree,
      ['rev-list', '--max-count=1', '--stdin'],
      input([...present, `^${(yield* shareUpstream(worktree)).tip}`]),
    )) !== ''
  );
});

/**
 * Removes the old history from the clone after a rewrite: the reflogs of the share branch and its remote, the
 * temporary heads, and then every unreachable object. The branches, tags and stashes of the user stay; the returned
 * lines name what still holds the old history. Does nothing without the marker, which stays until this worked.
 */
export const removeOldShareHistory = Effect.fn('share.removeOldHistory')(function* (team: {
  readonly name: string;
  readonly worktree: string;
}) {
  const {worktree} = team;
  const fs = yield* FileSystem.FileSystem;
  const remove = Effect.gen(function* () {
    const marker = yield* gitPath(worktree, OLD_HISTORY_MARKER);
    if (!(yield* fs.exists(marker))) return [];
    const old = new Set(lines(yield* fs.readFileString(marker)));
    const {branch, ref} = yield* shareUpstream(worktree);
    if (ref === undefined)
      return yield* ShareOperationError.make({message: 'The share branch has no upstream branch.'});
    const tracking = 'refs/remotes/origin/';
    const holders = yield* oldHistoryHolders(worktree, [branch, ref, `${tracking}HEAD`], old);
    for (const name of GIT_TEMPORARY_HEADS) yield* fs.remove(yield* gitPath(worktree, name), {force: true});
    // Not `--all`: the stash is a reflog, and the other branches are the user's own.
    const remotes = lines(yield* gitRequired(worktree, ['for-each-ref', '--format=%(refname)', tracking]));
    for (const name of ['HEAD', branch, ...remotes]) yield* expireReflog(worktree, name);
    yield* gitRequired(worktree, ['-c', 'gc.bigPackThreshold=0', 'gc', '--quiet', '--prune=now']);
    const others = holders.length === 0 && (yield* hasOldCommit(worktree, old));
    const resolutions = yield* gitPath(worktree, 'rr-cache');
    const recorded = (yield* fs.exists(resolutions)) && (yield* fs.readDirectory(resolutions)).length > 0;
    yield* fs.remove(marker);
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
