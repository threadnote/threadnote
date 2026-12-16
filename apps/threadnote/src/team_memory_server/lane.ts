import {
  Array as EffectArray,
  Cause,
  type Context,
  Effect,
  FileSystem,
  Option,
  Path,
  type Queue,
  type Semaphore,
  String as EffectString,
} from 'effect';
import {canonicalMemoryDocumentContent} from '@threadnote/memory/document';
import {type BinaryCommandResult, type CommandResult, runBinaryCommandEffect} from '@threadnote/platform/command';
import {syncDirectoryBestEffort, syncWritableFile} from '@threadnote/platform/file/durability';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {SystemInfo} from '@threadnote/platform/system';
import type {ResourceStore} from '@threadnote/store/resource-store';
import type {ShareWriteLock} from '../effect/share/lock.js';
import {
  publishShareGitChange,
  SHARE_GIT_FSYNC_CONFIG,
  SHARE_GIT_NO_ATTRIBUTES,
  type writeSharedWorktreeFile,
} from '../share/git.js';
import type {applySharedWorktreeFilesToCanonicalStore} from '../share/sync.js';
import type {ShareRuntime} from '../types.js';
import {runCommand} from '../utils.js';
import type {TeamMemoryConflictStore} from './conflicts.js';
import * as EffectRecord from 'effect/Record';
import type {TeamMemoryMetrics, TeamMemoryPushResult} from './metrics.js';
import type {TeamMemoryPurgeRegistry} from './purge_registry.js';
import type {SharePermanentFailure} from './share_health.js';
import type {TeamMemoryWriteJournal} from './write_journal.js';

/** Runs Git for the share pipeline. Tests script it; production runs `git` with Git fsync. */
export interface ShareGitRunner {
  /**
   * Runs `git -C <worktree> <args>` and returns the result; a non-zero exit is a result, not a failure. `input` is
   * sent on standard input.
   */
  readonly run: (worktree: string, args: readonly string[], input?: string) => Effect.Effect<CommandResult, unknown>;
  /**
   * Like `run`, with the standard output as bytes, for output that carries byte lengths such as `cat-file --batch`.
   * A runner without it makes those reads fall back to one `run` per object. `maxOutputBytes` raises the output limit
   * of the platform for one call; a history rewrite reads a stream over every rewritten commit.
   */
  readonly runBytes?: (
    worktree: string,
    args: readonly string[],
    input?: string | Uint8Array,
    options?: {readonly maxOutputBytes?: number},
  ) => Effect.Effect<BinaryCommandResult, unknown>;
  /** Stages and commits one path without a push. */
  readonly commit: (
    worktree: string,
    relativePath: string,
    message: string,
  ) => Effect.Effect<readonly string[], unknown>;
}

/**
 * The environment of server Git: the process environment with the C locale, so the Git messages that the writer
 * parses, such as a missing path in `git show`, are English on every pod, and with literal pathspecs: a memory path can
 * hold `[` or `*`, and no server Git call names more than the path that it gets. Git never goes into a submodule, so no
 * fetch, checkout, reset or rebase reads the `.gitmodules` file of the share, which anyone who pushes to it can damage.
 */
export const shareGitEnvironment = Effect.gen(function* () {
  const system = yield* SystemInfo;
  const environment = system.environment();
  const first = Number(environment.GIT_CONFIG_COUNT ?? 0) || 0;
  return {
    ...environment,
    GIT_CONFIG_COUNT: String(first + 2),
    [`GIT_CONFIG_KEY_${first}`]: 'fetch.recurseSubmodules',
    [`GIT_CONFIG_VALUE_${first}`]: 'false',
    [`GIT_CONFIG_KEY_${first + 1}`]: 'submodule.recurse',
    [`GIT_CONFIG_VALUE_${first + 1}`]: 'false',
    GIT_LITERAL_PATHSPECS: '1',
    LANG: 'C',
    LC_ALL: 'C',
  } satisfies NodeJS.ProcessEnv;
});

/** The Git commands that compare trees. For a submodule entry they read `.gitmodules`, unless an option decides. */
const COMPARING_COMMANDS = new Set(['diff', 'diff-tree', 'fast-export', 'log', 'status']);

/** The arguments of a server Git call: a comparing command shows a submodule entry as it is, without `.gitmodules`. */
const serverGitArguments = (worktree: string, args: readonly string[]) => {
  let command = 0;
  while (args[command] === '-c') command += 2;
  return [
    ...SHARE_GIT_FSYNC_CONFIG,
    '-C',
    worktree,
    ...args.slice(0, command + 1),
    ...(COMPARING_COMMANDS.has(args[command] ?? '') ? ['--ignore-submodules=none'] : []),
    ...args.slice(command + 1),
  ];
};

/** The contents that one Git process reads together. */
export const BLOB_GROUP_BYTES = 8 * 1024 * 1024;
/** The largest blob that the server reads. A common Git host refuses a file over 100 MB. */
export const MAX_BLOB_BYTES = 128 * 1024 * 1024;
/** Why a purge by ID cannot remove a version, for the operator hints. */
export const PURGE_TOO_LARGE_REASON = `a version over ${MAX_BLOB_BYTES / 1024 / 1024} MiB, the size limit of the server, which a retry by purge ID cannot remove`;
/** More than the header line of one object in `cat-file` output. */
const BLOB_HEADER_BYTES = 128;
/** The output limit of a list of every file of a share. */
const MAX_FILE_LIST_BYTES = 1024 * 1024 * 1024;

/**
 * Parses `git cat-file --batch` output, as bytes, for the requested objects in order: the content of each blob, or
 * `undefined` for a missing object. Returns `undefined` when the output does not have the expected form.
 */
export function parseCatFileBatch(bytes: Uint8Array, specs: readonly string[]) {
  const decoder = new TextDecoder();
  const result = new Map<string, Uint8Array | undefined>();
  let offset = 0;
  for (const spec of specs) {
    const end = bytes.indexOf(0x0a, offset);
    if (end < 0) return undefined;
    const header = decoder.decode(bytes.subarray(offset, end));
    if (EffectString.endsWith(' missing')(header)) {
      result.set(spec, undefined);
      offset = end + 1;
      continue;
    }
    const match = /^[0-9a-f]{40,64} (?<type>[a-z]+) (?<size>\d+)$/u.exec(header);
    if (match?.groups === undefined) return undefined;
    const size = Number(match.groups.size);
    if (end + 1 + size >= bytes.length || bytes[end + 1 + size] !== 0x0a) return undefined;
    result.set(spec, match.groups.type === 'blob' ? bytes.subarray(end + 1, end + 1 + size) : undefined);
    offset = end + 1 + size + 1;
  }
  return result;
}

/**
 * Reads blobs one after the other and gives each content to `use`. Git tells the sizes first, so one process reads
 * `group` bytes at most, or one larger blob alone, and only that output is in memory. `use` must not keep a content. A
 * blob over `blob` bytes is not read, and `use` gets `undefined`. It fails when Git cannot read a blob.
 */
export const readGitBlobs = <E, R>(
  git: Pick<ShareGitRunner, 'runBytes'>,
  worktree: string,
  blobs: readonly string[],
  use: (blob: string, content: Uint8Array | undefined) => Effect.Effect<void, E, R>,
  limits: {readonly blob: number; readonly group: number} = {blob: MAX_BLOB_BYTES, group: BLOB_GROUP_BYTES},
) =>
  Effect.gen(function* () {
    const ids = EffectArray.dedupe(blobs);
    const unreadable = Effect.fail('git-blob-unreadable' as const);
    if (git.runBytes === undefined) return yield* unreadable;
    if (ids.length === 0) return;
    const catFile = (option: string, names: readonly string[], maxOutputBytes: number) =>
      git.runBytes?.(worktree, ['cat-file', option], `${EffectArray.join(names, '\n')}\n`, {maxOutputBytes}) ??
      unreadable;
    const checked = yield* catFile('--batch-check', ids, ids.length * BLOB_HEADER_BYTES);
    const sizes = lines(new TextDecoder().decode(checked.stdout));
    let group: string[] = [];
    let bytes = 0;
    const readGroup = Effect.suspend(() => {
      const names = group;
      const maxOutputBytes = bytes + names.length * BLOB_HEADER_BYTES;
      group = [];
      bytes = 0;
      if (names.length === 0) return Effect.void;
      return Effect.gen(function* () {
        const parsed = parseCatFileBatch((yield* catFile('--batch', names, maxOutputBytes)).stdout, names);
        for (const name of names) {
          const content = parsed?.get(name);
          if (content === undefined) return yield* unreadable;
          yield* use(name, content);
        }
      });
    });
    for (const [index, id] of ids.entries()) {
      const match = /^[0-9a-f]{40,64} blob (\d+)$/u.exec(sizes[index] ?? '');
      if (match === null) return yield* unreadable;
      const size = Number(match[1]);
      if (size > limits.blob) {
        yield* use(id, undefined);
        continue;
      }
      if (bytes + size > limits.group) yield* readGroup;
      group.push(id);
      bytes += size;
    }
    yield* readGroup;
  });

/**
 * Makes Git ignore every `.gitattributes` file in a share clone of the writer, because anyone who pushes to the share
 * can write one: a filter, an encoding or a line ending rule would change the files that Git reads and writes. The
 * attributes file of the clone has precedence over the ones in the repository. A clone that the server makes has the
 * file before its first checkout. In an older clone whose repository has attributes, each file without a local change
 * first gets the exact bytes of Git, so no file looks changed.
 */
export const ignoreShareAttributes = Effect.fnUntraced(function* (
  git: Pick<ShareGitRunner, 'run' | 'runBytes'>,
  worktree: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(path.join(worktree, '.git')))) return;
  const found = yield* git.run(worktree, ['rev-parse', '--git-path', 'info/attributes']);
  if (found.exitCode !== 0) return yield* Effect.fail('git-directory-unknown' as const);
  const file = path.resolve(worktree, EffectString.trim(found.stdout));
  const current = yield* fs.readFileString(file).pipe(Effect.option);
  if (Option.isSome(current) && current.value === SHARE_GIT_NO_ATTRIBUTES) return;
  yield* fs.makeDirectory(path.dirname(file), {recursive: true});
  const list = (args: readonly string[]) =>
    git.runBytes === undefined
      ? Effect.fail('git-index-unreadable' as const)
      : Effect.map(git.runBytes(worktree, args, undefined, {maxOutputBytes: MAX_FILE_LIST_BYTES}), result =>
          new TextDecoder().decode(result.stdout),
        );
  const listed = yield* list(['ls-files', '--stage', '-z']);
  const tracked = [...EffectString.matchAll(/(100\d+) ([0-9a-f]+) 0\t([^\0]+)\0/gu)(listed)];
  const hasAttributes = EffectArray.some(tracked, entry => /(?:^|\/)\.gitattributes$/u.test(entry[3] ?? ''));
  if (hasAttributes) {
    const local = new Set(EffectString.split('\0')(yield* list(['diff', '--no-renames', '--name-only', '-z', 'HEAD'])));
    // Git compares the size that the index has before it reads a file, so each entry is written again without it. This
    // comes first, so a failure or a crash in a later step leaves no file that looks changed.
    const entries = EffectArray.map(tracked, ([, mode, blob, name]) => `${mode} ${blob}\t${name}\0`);
    const reset = yield* git.run(worktree, ['update-index', '-z', '--index-info'], EffectArray.join(entries, ''));
    if (reset.exitCode !== 0) return yield* Effect.fail('git-index-unwritable' as const);
    const clean = EffectArray.groupBy(
      EffectArray.filter(tracked, entry => !local.has(entry[3] ?? '')),
      entry => entry[2] ?? '',
    );
    yield* readGitBlobs(git, worktree, EffectRecord.keys(clean), (blob, content) =>
      Effect.gen(function* () {
        if (content === undefined) return yield* Effect.fail('git-blob-too-large' as const);
        for (const [, mode, , name = ''] of clean[blob] ?? []) {
          const target = path.join(worktree, name);
          const present = yield* fs.readFile(target).pipe(Effect.option);
          if (Option.isNone(present) || Buffer.from(present.value).equals(content)) continue;
          // Through a rename, so a crash leaves the old or the new content.
          yield* fs.writeFile(`${file}.tmp`, content);
          if (mode === '100755') yield* fs.chmod(`${file}.tmp`, 0o755);
          yield* fs.rename(`${file}.tmp`, target);
        }
      }),
    );
  }
  yield* fs.writeFileString(file, SHARE_GIT_NO_ATTRIBUTES);
  if (hasAttributes) yield* git.run(worktree, ['update-index', '-q', '--refresh']);
});

export const makeDefaultShareGitRunner = Effect.fnUntraced(function* () {
  const services = yield* Effect.context<
    | SystemInfo
    | Effect.Services<ReturnType<typeof runCommand>>
    | Effect.Services<ReturnType<typeof runBinaryCommandEffect>>
    | Effect.Services<ReturnType<typeof publishShareGitChange>>
  >();
  const withEnvironment = <A, E, R>(run: (env: NodeJS.ProcessEnv) => Effect.Effect<A, E, R>) =>
    Effect.flatMap(shareGitEnvironment, run).pipe(Effect.provideContext(services));
  return {
    commit: (worktree, relativePath, message) =>
      withEnvironment(env => publishShareGitChange(worktree, relativePath, message, {env, fsync: true, push: false})),
    run: (worktree, args, input) =>
      withEnvironment(env =>
        runCommand('git', serverGitArguments(worktree, args), {
          allowFailure: true,
          env,
          ...(input === undefined ? {} : {input: new TextEncoder().encode(input)}),
        }),
      ),
    // A non-zero exit fails here; the callers fall back to `run`.
    runBytes: (worktree, args, input, options) =>
      withEnvironment(env =>
        runBinaryCommandEffect('git', serverGitArguments(worktree, args), {
          env,
          ...(input === undefined ? {} : {input: typeof input === 'string' ? new TextEncoder().encode(input) : input}),
          ...(options?.maxOutputBytes === undefined ? {} : {maxOutputBytes: options.maxOutputBytes}),
        }),
      ),
  } satisfies ShareGitRunner;
});

/**
 * Logs a failure or a defect with `message` and succeeds with `fallback`; an interrupt stays an interrupt, so the
 * fiber still stops.
 */
export const catchLogged =
  <B>(message: string, fallback: B) =>
  <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A | B, never, R> =>
    Effect.catchCause(self, cause =>
      Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.as(Effect.logError(message, cause), fallback),
    );

/**
 * Writes a JSON file of the writer data home durably: a temporary file is written and fsynced, then renamed over the
 * file, and the directory is fsynced. A reader sees the old or the new content, never a torn file.
 */
export const writeJsonFileDurably = (fs: FileSystem.FileSystem, directory: string, file: string, value: unknown) =>
  Effect.gen(function* () {
    const temporary = `${file}.tmp`;
    yield* fs.makeDirectory(directory, {recursive: true, mode: 0o700});
    yield* fs.writeFileString(temporary, JSON.stringify(value), {mode: 0o600});
    yield* syncWritableFile(fs, temporary);
    yield* fs.rename(temporary, file);
    yield* syncDirectoryBestEffort(fs, directory);
  });

/** One local commit that the remote does not have yet. Entries are compared by identity. */
export interface PendingCommit {
  /** When the writer first counted the commit: its start, or the local commit after it. */
  readonly at: number;
}

/**
 * The store sync marker of a share: Git brought remote content into HEAD, so the native store and the recall index
 * may lag HEAD since `from`. It is durable from before the rebase until the lost local versions are recorded and the
 * store followed Git; while it is set, the share accepts no durable write (see `storeFollowsGit`).
 */
export interface StoreSyncMarker {
  /**
   * HEAD before the first rebase that the store has not followed yet. `undefined` when the marker file did not
   * parse: the store then follows every owned memory path of HEAD.
   */
  readonly from: string | undefined;
  /**
   * The rebases whose lost local versions are not recorded yet: HEAD before the first of them and the remote commit
   * of the last one. `undefined` once the capture is durable, so the next rebase starts its capture at its own HEAD.
   */
  capture: {readonly from: string; readonly onto: string} | undefined;
  /** When the marker was first set, in epoch milliseconds; a marker older than the stuck age makes the share `stuck`. */
  readonly since: number;
  /**
   * True, in memory only, when the marker covers only commits of the server itself (a volume recovery restore), which
   * have their own journal records, so the follow journals no `remote` records. A marker read after a crash lacks it
   * and journals them again, which is harmless.
   */
  readonly own?: boolean;
  /**
   * True after a config onboarding ingest (see `finishShareOnboarding`), or for a registered share that readers may
   * lack (see `requireShareJournal`): the store has every owned memory file of HEAD (`from` is `undefined`), so the
   * follow does not fill it again; it only journals the files as one `remote` batch, which the feed lacks. A rebase
   * that replaces the marker drops it, and the store follows all of HEAD.
   */
  readonly ingested?: boolean;
}

/** Why the store cannot load a remote file. These refusals do not change when the apply is tried again. */
export type UnresolvedRemoteReason = 'identity-changed' | 'unparseable';

export interface Lane {
  readonly share: string;
  readonly worktree: string;
  /** The share root URI; a memory URI is this root, a slash, and its worktree path. */
  readonly root: string;
  readonly lock: ShareWriteLock;
  /**
   * Serializes the network Git commands of the share, `git fetch` and `git push`, which both update
   * `refs/remotes/origin/<branch>`. It is apart from `lock`, so writes never wait for the network. Lock order: it
   * comes before `lock`, so it is never taken while `lock` is held. It is held around one network Git command, or
   * around the local cleanup of a purge, which takes `lock` after it.
   */
  readonly network: Semaphore.Semaphore;
  readonly wake: Queue.Queue<void>;
  /** The operator retry: it ends a backoff wait at once. */
  readonly retryNow: Queue.Queue<void>;
  branch: string | undefined;
  /** The class of the last push attempt; `undefined` after `clearStalePushFailure` cleared a failure. */
  lastPush: TeamMemoryPushResult | undefined;
  /** Why the last push failure no longer shows; a new push attempt clears it. */
  lastPushCleared: 'backlog-empty' | undefined;
  pending: PendingCommit[];
  retrying: boolean;
  recovering: boolean;
  permanentFailure: SharePermanentFailure | undefined;
  backoffMilliseconds: number;
  /** When the backoff wait of a failed push ends, in epoch milliseconds; `undefined` outside a backoff. */
  retryAt: number | undefined;
  authRetried: boolean;
  /** Set while the store may lag HEAD; see `StoreSyncMarker`. */
  storeSync: StoreSyncMarker | undefined;
  /** Memory files that a crash left uncommitted and that do not match the store; `undefined` when unchecked. */
  unresolvedFiles: readonly string[] | undefined;
  /** The count of all such files; the list is capped. */
  unresolvedTotal: number;
  /**
   * Remote files in HEAD that the store refuses for good, by worktree path. The store keeps its last good copy, reads
   * serve it, and writes to such a memory fail; the share follows Git for every other file.
   */
  unresolvedRemote: Map<string, UnresolvedRemoteReason>;
  /**
   * Set while a purge rewrites the share history: the share refuses durable writes and its refreshes pause. While it
   * is `draining`, the push lane still pushes the backlog. While it is `holding`, nothing but the purge changes HEAD
   * or the remote branch, and HEAD may be a rewrite that the remote does not have, so no rebase and no normal push may
   * run on it.
   */
  purge: {readonly id: string; readonly phase: 'draining' | 'holding'} | undefined;
  /** Signals that the backlog or the store sync marker may have cleared, for a purge that waits for it. */
  readonly idle: Queue.Queue<void>;
  /** HEAD up to which the history was checked for purged versions; `undefined` before the first check. */
  purgeCheckedThrough: string | undefined;
}

/** True while only the purge may move HEAD of the share or push it. */
export const isHeldByPurge = (lane: Lane) => lane.purge?.phase === 'holding';

/** The services that the lane modules provide to their store and worktree steps. */
export type LaneServices =
  | FileSystem.FileSystem
  | Path.Path
  | ResourceStore
  | Effect.Services<ReturnType<typeof applySharedWorktreeFilesToCanonicalStore>>
  | Effect.Services<ReturnType<typeof writeSharedWorktreeFile>>;

/** What the reconcile and push lane modules share with the writer. */
export interface LaneDependencies {
  readonly git: ShareGitRunner;
  readonly journal: TeamMemoryWriteJournal;
  readonly conflicts: TeamMemoryConflictStore;
  readonly metrics: Pick<
    TeamMemoryMetrics,
    'purgeTombstoneHit' | 'sharePush' | 'shareRebaseConflict' | 'shareTokenFailure'
  >;
  readonly runtime: ShareRuntime;
  /** What the purges and the share tombstones keep out of the store. */
  readonly purges: TeamMemoryPurgeRegistry;
  readonly services: Context.Context<LaneServices>;
  /**
   * True while volume recovery still brings this memory file of a lost volume into Git (see
   * `TeamMemoryWriterOptions.restoredPendingPath`).
   */
  readonly restoredPendingPath?: (share: string, path: string) => boolean;
}

/** Records the class of a push attempt. */
export const recordPushResult = (lane: Lane, result: TeamMemoryPushResult) => {
  lane.lastPush = result;
  lane.lastPushCleared = undefined;
};

/**
 * Clears a push failure when the backlog became empty without a push, for example after a rebase that dropped every
 * local commit, or a backlog reread that found no unpushed commit. The failure then no longer applies to any commit, so
 * the share status must not show it as current (issue #1472).
 */
export const clearStalePushFailure = (lane: Lane) => {
  if (lane.pending.length > 0 || lane.lastPush === undefined || lane.lastPush === 'ok') return;
  lane.lastPush = undefined;
  lane.lastPushCleared = 'backlog-empty';
};

/** The version prefix of the journal digest of durable content. */
const DIGEST_VERSION = 'sha256c1:';

/**
 * The journal digest of durable content: the versioned SHA-256 of the canonical memory document content, so a store
 * copy and a worktree copy of the same memory compare equal.
 */
export const teamMemoryContentDigest = (content: string) =>
  `${DIGEST_VERSION}${sha256HexSync(canonicalMemoryDocumentContent(content))}`;

export const sameContent = (left: string | undefined, right: string | undefined) =>
  left === undefined || right === undefined
    ? left === right
    : canonicalMemoryDocumentContent(left) === canonicalMemoryDocumentContent(right);

/** Memory files that the writer owns in a share worktree: durable project memories. */
export const OWNED_MEMORY_PATH = /^durable\/projects\/(?:[^/.][^/]*\/)+[^/.][^/]*\.md$/u;
/** The worktree directory of the owned memory files, for path-limited Git commands. */
export const OWNED_MEMORY_DIRECTORY = 'durable/projects';

/** The most uncommitted worktree paths that a share status names. */
export const MAX_UNRESOLVED_FILES = 20;

export const lines = (text: string) => EffectArray.filter(EffectString.split('\n')(EffectString.trim(text)), Boolean);

const COUNT = /^\d{1,9}$/u;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

/** A count that Git printed, or `undefined` when the command failed or printed anything else. */
export const parseGitCount = (result: CommandResult) => {
  const text = EffectString.trim(result.stdout);
  return result.exitCode === 0 && COUNT.test(text) ? Number(text) : undefined;
};

/** A full object name that Git printed, or `undefined` when the command failed or printed anything else. */
export const parseGitSha = (result: CommandResult) => {
  const text = EffectString.trim(result.stdout);
  return result.exitCode === 0 && SHA.test(text) ? text : undefined;
};

export type PushFailureClass = Exclude<TeamMemoryPushResult, 'ok'>;

/** Only clearly permanent causes stop a share; a generic `[remote rejected]` such as a ref lock race retries. */
const PERMANENT_PUSH_FAILURE =
  /permission to \S+ denied|repository not found|does not appear to be a git repository|protected branch|permission denied \(publickey\)/iu;
const AUTH_PUSH_FAILURE = /authentication failed|could not read username|invalid username or password|access denied/iu;
const REJECTED_PUSH_FAILURE = /non-fast-forward|\(fetch first\)|\[rejected\]|updates were rejected/iu;
const RATE_LIMITED_PUSH_FAILURE = /rate limit|too many requests|returned error: 429/iu;
const HTTP_STATUS = /returned error: (?<status>\d{3})/u;

/**
 * Classifies the output of a failed push or fetch. The HTTP status decides first where Git prints one: `401` is an
 * expired token that the credential helper reads again, `403` and `404` are lost access, and `5xx` is transient. A
 * rate limit is transient even with `403`. Without a status, a policy rejection and lost access are permanent, an
 * authentication message is `auth`, a non-fast-forward needs a fetch and rebase, and anything else, such as a
 * network error, is transient.
 */
export function classifyPushFailure(output: string): PushFailureClass {
  if (RATE_LIMITED_PUSH_FAILURE.test(output)) return 'transient';
  const status = Number(HTTP_STATUS.exec(output)?.groups?.status ?? Number.NaN);
  if (status === 401) return 'auth';
  if (status === 403 || status === 404) return 'permanent';
  if (status >= 500) return 'transient';
  if (PERMANENT_PUSH_FAILURE.test(output)) return 'permanent';
  if (AUTH_PUSH_FAILURE.test(output)) return 'auth';
  if (REJECTED_PUSH_FAILURE.test(output)) return 'rejected';
  return 'transient';
}
