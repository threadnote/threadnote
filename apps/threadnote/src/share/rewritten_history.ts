import {Array as EffectArray, Console, Effect, FileSystem, Option, Path, String as EffectString} from 'effect';
import {runBinaryCommandEffect} from '@threadnote/platform/command';
import {runCommand} from '../utils.js';
import {type ChangedFile, DEFAULT_GIT_REMOTE_NAME, ShareOperationError} from './core.js';
import {GIT_SUBMODULES_AS_ENTRIES, gitOutput, listChangedFiles, mergeChanges} from './git.js';
import {
  decodeSharePurgeTombstones,
  matchSharePurgeTombstone,
  MAX_SHARE_PURGE_TOMBSTONE_BYTES,
  mergeSharePurgeTombstones,
  SHARE_PURGE_TOMBSTONE_FILE,
  sharePurgePathHash,
  type SharePurgeTombstone,
} from './purge_tombstone.js';

/**
 * Laptop sync after the remote rewrote the history of a share, which the team memory server does to purge a memory.
 * The old commits hold the purged text, so a plain rebase would push them back.
 *
 * Order, and what a crash at each point leaves:
 * 1. `prepareShareReplay` finds the local work that the remote never had. It writes the marker of the old history and,
 *    through `beforeMove`, the pending ingest. A crash changes nothing else, and the next sync starts again.
 * 2. It moves the branch to one commit with that work, on the old base. A crash leaves a branch that holds all the
 *    kept work and still needs the replay, which the next sync does.
 * 3. The caller rebases that commit onto the remote branch. A conflict stops there, as in every other sync.
 * 4. The caller applies the changes to the store. The pending ingest of step 1 covers a crash from here on.
 * 5. `removeOldShareHistory` removes the old objects. The marker stays until that worked.
 */

/** In the Git directory: the commits of the old history, until their objects are gone. */
const OLD_HISTORY_MARKER = 'threadnote-share-old-history';
const REPLAY_INDEX = 'threadnote-share-replay-index';
/** More positions than this cannot pass the command line limit of Windows; `--fork-point` reads all of them. */
const MAX_UPSTREAM_POSITIONS = 256;
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const ABSENT_BLOB = /^0+$/u;
const GIT_MODE_SUBMODULE = '160000';
/** A file change of `--raw --no-abbrev -z`: the modes, the blobs and the path, old before new. */
const RAW_CHANGE = /:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) [A-Z]\d*\0([^\0]+)\0/gu;
const RAW_OPTIONS = ['--raw', '--no-renames', '--no-abbrev', '--no-ext-diff', GIT_SUBMODULES_AS_ENTRIES, '-z'];
const LOG_CONFIG = ['-c', 'log.showRoot=true', '-c', 'log.showSignature=false'];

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

/** Runs a Git command that must work. Nothing is lost when it does not: each caller can start again. */
const gitRequired = Effect.fn('share.gitRequired')(function* (
  worktree: string,
  args: readonly string[],
  options: {readonly input?: string; readonly trustedGitIndexFile?: string} = {},
) {
  const {input, ...rest} = options;
  const result = yield* runCommand('git', ['-C', worktree, ...args], {
    allowFailure: true,
    maxOutputBytes: 0,
    ...rest,
    ...(input === undefined ? {} : {input: new TextEncoder().encode(input)}),
  });
  if (result.exitCode !== 0)
    return yield* ShareOperationError.make({
      message: `Could not prepare the sync of ${worktree} with the remote history: ${EffectString.trim(result.stderr) || `git ${args[0]} failed`}`,
    });
  return result.stdout;
});

const gitPath = Effect.fn('share.gitPath')(function* (worktree: string, name: string) {
  const path = yield* Path.Path;
  return path.resolve(worktree, EffectString.trim(yield* gitRequired(worktree, ['rev-parse', '--git-path', name])));
});

const upstreamRefOf = (worktree: string) => gitOutput(worktree, ['rev-parse', '--symbolic-full-name', '@{u}'], false);

/**
 * Compares the local branch with every position that the remote branch is known to have had: the reflog of the
 * remote-tracking ref, because an earlier fetch can have moved it, and `upstreamBefore`, its value before the fetch of
 * this sync. A commit in one of these positions was shared, so it is no local work. `undefined` without an upstream.
 */
export const inspectShareHistory = Effect.fn('share.inspectHistory')(function* (
  worktree: string,
  upstreamBefore?: string,
) {
  const upstreamRef = yield* upstreamRefOf(worktree);
  const upstream = yield* gitOutput(worktree, ['rev-parse', '--verify', '--quiet', '@{u}^{commit}'], false);
  const head = yield* gitOutput(worktree, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], false);
  if (upstreamRef === undefined || upstream === undefined || head === undefined) return undefined;
  // The fork point also reads the value from before the first entry of the reflog, which is the one of the clone.
  const forkPoint = yield* gitOutput(worktree, ['merge-base', '--fork-point', upstreamRef, 'HEAD'], false);
  const reflog = yield* gitOutput(
    worktree,
    [...LOG_CONFIG, 'reflog', 'show', '--format=%H', `--max-count=${MAX_UPSTREAM_POSITIONS}`, upstreamRef, '--'],
    false,
  );
  const positions = EffectArray.dedupe(
    EffectArray.filter([upstreamBefore ?? '', forkPoint ?? '', ...lines(reflog)], commit => COMMIT_ID.test(commit)),
  );
  const bases = lines(yield* gitOutput(worktree, ['merge-base', '--all', 'HEAD', upstream, ...positions], false));
  const notInUpstream =
    positions.length === 0 ? undefined : yield* gitOutput(worktree, ['rev-list', ...positions, `^${upstream}`], false);
  const oldCommits = EffectArray.filter(lines(notInUpstream), commit => COMMIT_ID.test(commit));
  const old = new Set(oldCommits);
  const unpushedRange = [head, `^${upstream}`, ...EffectArray.map(positions, commit => `^${commit}`)];
  const unpushed = yield* gitOutput(worktree, ['rev-list', '--count', ...unpushedRange], false);
  if (unpushed === undefined) return undefined;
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
    unpushed: Number.parseInt(unpushed, 10) || 0,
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
  const changed = yield* gitOutput(
    worktree,
    ['status', '--porcelain', '--untracked-files=all', GIT_SUBMODULES_AS_ENTRIES, '--', file],
    false,
  );
  if (changed === undefined || changed === '') return;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* runCommand('git', ['-C', worktree, 'reset', '--quiet', 'HEAD', '--', file], {allowFailure: true});
  yield* fs.remove(path.join(worktree, SHARE_PURGE_TOMBSTONE_FILE), {force: true, recursive: true});
  if ((yield* gitOutput(worktree, ['ls-files', '--', file], false)) !== '')
    yield* runCommand('git', ['-C', worktree, 'checkout', 'HEAD', '--', file], {allowFailure: true});
});

/**
 * The tombstones in the remote branch. Anyone who pushes to the share can write them, so a file that is damaged, too
 * large or no regular file counts as empty: then nothing is dropped, and the sync goes on.
 */
const upstreamTombstones = Effect.fn('share.upstreamPurgeTombstones')(function* (worktree: string, upstream: string) {
  const entry = yield* gitOutput(
    worktree,
    ['ls-tree', '-l', upstream, '--', `:(top,literal)${SHARE_PURGE_TOMBSTONE_FILE}`],
    false,
  );
  if (entry === undefined || entry === '') return [];
  const [, blob, size] = /^100(?:644|755) blob ([0-9a-f]+) +(\d+)\t/u.exec(entry) ?? [];
  const text =
    blob !== undefined && Number(size) <= MAX_SHARE_PURGE_TOMBSTONE_BYTES
      ? yield* gitOutput(worktree, ['cat-file', 'blob', blob], false)
      : undefined;
  const entries = text === undefined ? undefined : decodeSharePurgeTombstones(text);
  if (entries === undefined)
    yield* Console.warn(
      `share sync: the purge tombstone file of ${worktree} cannot be read. A local change of a purged memory can stop the sync with a conflict.`,
    );
  // One entry for each path, also when the file names a path twice.
  return mergeSharePurgeTombstones(entries ?? [], []);
});

/** True when a blob at a path is a purged version of that path. */
const isPurgedBlob = Effect.fn('share.isPurgedBlob')(function* (
  worktree: string,
  tombstones: readonly SharePurgeTombstone[],
  relativePath: string,
  object: string,
) {
  // The digest is the one of the bytes, so the content must not go through text.
  const result = yield* runBinaryCommandEffect('git', ['-C', worktree, 'cat-file', 'blob', object], {
    allowFailure: true,
    maxOutputBytes: 0,
  });
  return result.exitCode === 0 && matchSharePurgeTombstone(tombstones, relativePath, result.stdout) !== undefined;
});

const hasTombstone = (tombstones: readonly SharePurgeTombstone[], relativePath: string) =>
  tombstones.length > 0 && EffectArray.some(tombstones, ({pathHash}) => pathHash === sharePurgePathHash(relativePath));

/**
 * Marks the changes that replace or delete a purged version, so the store drops that version also when a new memory
 * has its path, and no pending change keeps its text.
 */
export const markPurgedShareChanges = (
  worktree: string,
  tombstones: readonly SharePurgeTombstone[],
  changes: readonly ChangedFile[],
) =>
  Effect.forEach(changes, change =>
    change.previousRevision === undefined || !hasTombstone(tombstones, change.relativePath)
      ? Effect.succeed(change)
      : Effect.map(
          isPurgedBlob(worktree, tombstones, change.relativePath, `${change.previousRevision}:${change.relativePath}`),
          (purged): ChangedFile => (purged ? {...change, previousPurged: true, previousRevision: undefined} : change),
        ),
  );

/** The paths whose local, unpushed change holds a purged version or starts from one. */
const locallyPurgedPaths = Effect.fn('share.locallyPurgedPaths')(function* (
  worktree: string,
  tombstones: readonly SharePurgeTombstone[],
  changes: readonly RawChange[],
) {
  const purged = new Set<string>();
  const checked = new Set<string>();
  for (const change of changes) {
    if (!hasTombstone(tombstones, change.path)) continue;
    for (const [mode, blob] of [
      [change.oldMode, change.oldBlob],
      [change.mode, change.blob],
    ] as const) {
      const key = `${blob}\0${change.path}`;
      if (mode === GIT_MODE_SUBMODULE || ABSENT_BLOB.test(blob) || checked.has(key)) continue;
      checked.add(key);
      if (yield* isPurgedBlob(worktree, tombstones, change.path, blob)) purged.add(change.path);
    }
  }
  return purged;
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

export interface ShareReplay {
  /** The arguments of the `git rebase` that puts the kept local work on the remote branch. */
  readonly rebase: readonly string[];
  /** What the store must apply, in addition to the difference between the old and the new HEAD. */
  readonly changes: readonly ChangedFile[];
}

/**
 * Prepares the sync of a branch that must not be rebased as it is: the remote branch does not contain its base any
 * more, or its unpushed commits hold a purged version or a change of the tombstone file. The second case also covers a
 * purge that only deleted the file in a new commit, and a branch that an older Threadnote rebased onto the new history.
 *
 * The local work is the difference between the base and HEAD, as one commit, without the purged versions and the
 * tombstone file. `beforeMove` gets the changes to persist and the lines to report before anything moves. Returns no
 * `replay` for a normal sync, which the caller then does as before.
 */
export const prepareShareReplay = Effect.fn('share.prepareReplay')(function* <E, R>(
  team: {readonly name: string; readonly worktree: string},
  history: ShareHistory,
  options: {
    /** HEAD before this sync committed anything: the version that the store has. */
    readonly beforeRev: string;
    readonly message: string;
    readonly beforeMove: (changes: readonly ChangedFile[], report: readonly string[]) => Effect.Effect<void, E, R>;
  },
) {
  const {worktree} = team;
  const {head, upstream} = history;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tombstones = yield* upstreamTombstones(worktree, upstream);
  const local =
    history.unpushed === 0
      ? []
      : rawChanges(
          yield* gitRequired(worktree, [
            ...LOG_CONFIG,
            'log',
            '-m',
            ...RAW_OPTIONS,
            '--format=',
            ...history.unpushedRange,
          ]),
        );
  const purged = yield* locallyPurgedPaths(worktree, tombstones, local);
  const replays =
    history.rewritten ||
    purged.size > 0 ||
    EffectArray.some(local, change => change.path === SHARE_PURGE_TOMBSTONE_FILE);
  const oldCommits = [
    ...history.oldCommits,
    ...(replays ? lines(yield* gitRequired(worktree, ['rev-list', head, `^${upstream}`])) : []),
  ];
  if (oldCommits.length > 0) {
    const marker = yield* gitPath(worktree, OLD_HISTORY_MARKER);
    const known = yield* fs.readFileString(marker).pipe(Effect.orElseSucceed(() => ''));
    yield* fs.writeFileString(
      marker,
      `${EffectArray.join(EffectArray.dedupe([...lines(known), ...oldCommits]), '\n')}\n`,
    );
  }
  if (!replays) return {tombstones};

  // Without any common commit, the local work is every file that the remote never had.
  const base =
    history.base ??
    EffectString.trim(
      yield* gitRequired(worktree, [
        'commit-tree',
        EffectString.trim(yield* gitRequired(worktree, ['mktree'], {input: ''})),
        '-m',
        options.message,
      ]),
    );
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
              ...LOG_CONFIG,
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
    yield* markPurgedShareChanges(worktree, tombstones, yield* listChangedFiles(worktree, options.beforeRev, upstream)),
    EffectArray.map(kept, change => changed(change.path, !ABSENT_BLOB.test(change.blob))),
    yield* Effect.forEach(purged, relativePath =>
      Effect.map(
        gitOutput(worktree, ['rev-parse', '--verify', '--quiet', `${upstream}:${relativePath}`], false),
        (blob): ChangedFile => ({...changed(relativePath, blob !== undefined), previousPurged: true}),
      ),
    ),
  );
  yield* options.beforeMove(changes, [
    ...(history.rewritten
      ? [
          `The remote history of shared team "${team.name}" was rewritten, for example to purge a memory. This clone moves to the new history and keeps ${kept.length} unpushed file change(s).`,
        ]
      : []),
    ...EffectArray.map(
      dropped,
      change => `Dropped the local change of ${change.path} in shared team "${team.name}": that memory was purged.`,
    ),
    ...(kept.length === own.length
      ? []
      : [
          `Took the remote version of ${own.length - kept.length} file(s) in shared team "${team.name}" whose local version the remote already had.`,
        ]),
  ]);
  if (target !== head) yield* gitRequired(worktree, ['reset', '--quiet', '--keep', target]);
  return {replay: {changes, rebase: ['--onto', upstream, base]} satisfies ShareReplay, tombstones};
});

/** The refs and stashes, other than the share branch, that still hold a commit of the old history. */
const oldHistoryHolders = Effect.fn('share.oldHistoryHolders')(function* (
  worktree: string,
  own: readonly string[],
  old: ReadonlySet<string>,
) {
  const refs = lines(
    yield* gitOutput(worktree, ['for-each-ref', '--format=%(objectname) %(refname)', '--no-merged=@{u}'], false),
  );
  const stashes = lines(yield* gitOutput(worktree, [...LOG_CONFIG, 'stash', 'list', '--format=%H %gd'], false));
  const holders: string[] = [];
  for (const entry of [...refs, ...stashes]) {
    const [commit = '', name = ''] = EffectString.split(' ')(entry);
    if (name === 'refs/stash' || own.includes(name)) continue;
    const held = lines(yield* gitOutput(worktree, ['rev-list', commit, '^@{u}', '--'], false));
    if (EffectArray.some(held, candidate => old.has(candidate))) holders.push(name);
  }
  return holders;
});

/**
 * Removes the old history from the clone after a rewrite: the reflogs of the share branch and its remote, the
 * temporary heads, and then every unreachable object. The branches, tags and stashes of the user stay; the returned
 * lines name the ones that still hold the old history. Does nothing without the marker, which stays until this worked.
 */
export const removeOldShareHistory = Effect.fn('share.removeOldHistory')(function* (
  team: {readonly name: string; readonly worktree: string},
  networkTimeoutMilliseconds: number,
) {
  const {worktree} = team;
  const fs = yield* FileSystem.FileSystem;
  const remove = Effect.gen(function* () {
    const marker = yield* gitPath(worktree, OLD_HISTORY_MARKER);
    if (!(yield* fs.exists(marker))) return [];
    const old = new Set(lines(yield* fs.readFileString(marker)));
    const branch = yield* gitOutput(worktree, ['symbolic-ref', '--quiet', 'HEAD'], false);
    const upstreamRef = yield* upstreamRefOf(worktree);
    if (branch === undefined || upstreamRef === undefined) return [];
    const tracking = `refs/remotes/${DEFAULT_GIT_REMOTE_NAME}/`;
    const own = [branch, upstreamRef, `${tracking}HEAD`];
    let holders = yield* oldHistoryHolders(worktree, own, old);
    if (EffectArray.some(holders, name => EffectString.startsWith(tracking)(name))) {
      // A branch that the remote does not have any more only looks like one that still holds the old history.
      yield* runCommand('git', ['-C', worktree, 'remote', 'prune', DEFAULT_GIT_REMOTE_NAME], {
        allowFailure: true,
        timeoutMs: networkTimeoutMilliseconds,
      }).pipe(Effect.ignore);
      holders = yield* oldHistoryHolders(worktree, own, old);
    }
    for (const name of ['FETCH_HEAD', 'ORIG_HEAD', 'REBASE_HEAD', 'AUTO_MERGE'])
      yield* fs.remove(yield* gitPath(worktree, name), {force: true});
    // Not `--all`: the stash is a reflog, and the other branches are the user's own.
    const remotes = lines(yield* gitRequired(worktree, ['for-each-ref', '--format=%(refname)', tracking]));
    for (const ref of ['HEAD', branch, ...remotes])
      if ((yield* gitOutput(worktree, ['reflog', 'exists', ref], false)) !== undefined)
        yield* gitRequired(worktree, ['reflog', 'expire', '--expire=now', '--expire-unreachable=now', ref]);
    yield* gitRequired(worktree, ['-c', 'gc.bigPackThreshold=0', 'gc', '--quiet', '--prune=now']);
    yield* fs.remove(marker);
    return holders.length === 0
      ? []
      : [
          `The old history of shared team "${team.name}" stays in this clone, because these references still hold it: ${EffectArray.join(holders, ', ')}. Delete them in ${worktree} when you do not need them.`,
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

/**
 * Forgets the earlier positions of the remote branch. After the remote URL changed they belong to another repository,
 * and a new remote without them must not look like a rewritten history.
 */
export const forgetShareUpstreamPositions = Effect.fn('share.forgetUpstreamPositions')(function* (worktree: string) {
  const upstreamRef = yield* upstreamRefOf(worktree);
  if (upstreamRef === undefined) return;
  yield* runCommand(
    'git',
    ['-C', worktree, 'reflog', 'expire', '--expire=now', '--expire-unreachable=now', upstreamRef],
    {allowFailure: true},
  );
});
