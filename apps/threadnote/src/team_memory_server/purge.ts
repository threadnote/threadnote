import {
  Array as EffectArray,
  Cause,
  Clock,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Queue,
  Schema,
  Semaphore,
  String as EffectString,
} from 'effect';
import {SecureRandom} from 'effect/crypto';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {memoryIdFromIdentityAlias} from '@threadnote/memory/identity-alias';
import {withMemoryUriLocks} from '@threadnote/memory/lock';
import {SystemInfo} from '@threadnote/platform/system';
import {expireRecallIndexValidation, loadRecallIndexData, loadRecallMemoryIdentities} from '@threadnote/recall/index';
import {canonicalResourceUri, parseResourceId, resourceIdWithoutAnchor} from '@threadnote/store/resource-id';
import {ResourceStore} from '@threadnote/store/resource-store';
import {uriSegment} from '@threadnote/workspace/manifest';
import {cursorCloudMemoryRoot} from '../cursor/cloud.js';
import {expandPersonalMemoryReference} from '../memory/personal_reference.js';
import {
  decodeSharePurgeTombstones,
  encodeSharePurgeTombstones,
  MAX_SHARE_PURGE_TOMBSTONE_BYTES,
  mergeSharePurgedVersions,
  mergeSharePurgeTombstones,
  SHARE_PURGE_TOMBSTONE_FILE,
  sharePurgeFileDigest,
  sharePurgePathHash,
  type SharePurgedVersion,
  sharePurgedVersion,
  type SharePurgeTombstone,
} from '../share/purge_tombstone.js';
import {CHANGE_FEED_PREFIX, changeFeedKeySequence, decodeChangeFeedRecord} from './change_feed.js';
import type {TeamMemoryServerConflict} from './conflicts.js';
import {compactTeamMemoryIndexes, IndexCompactionError} from './index_compaction.js';
import {
  type Lane,
  onNetwork,
  OWNED_MEMORY_DIRECTORY,
  OWNED_MEMORY_PATH,
  parseGitCount,
  parseGitSha,
  PURGE_TOO_LARGE_REASON,
} from './lane.js';
import type {TeamMemoryMetrics} from './metrics.js';
import {randomHex, type TeamMemoryObjectStore} from './object_store.js';
import {type PurgeGitTarget, PurgeGitError, type PurgeHistoryChange} from './purge_git.js';
import {
  makeTeamMemoryPurgeRegistry,
  TEAM_MEMORY_PURGE_LIMITS,
  teamMemoryPurgeUriHash,
  type TeamMemoryPurgeWait,
} from './purge_registry.js';
import {writeTeamMemoryPurgeLog} from './request_log.js';
import {
  decodeSnapshotArchive,
  isSnapshotArchivePart,
  isTeamMemoryHandoffUri,
  listSnapshotKeys,
  type makeTeamMemorySnapshots,
  readSnapshotManifest,
  readSnapshotParts,
  readWorktreeMemoryFile,
  teamMemoryHandoffsRoot,
} from './snapshots.js';
import {
  makeTeamMemoryWriteJournal,
  TEAM_MEMORY_WRITE_JOURNAL_PATH,
  type TeamMemoryPurgeRecord,
  TeamMemoryPurgeRecordSchema,
  type TeamMemoryWriteJournal,
} from './write_journal.js';
import type {TeamMemoryWriter, TeamMemoryWriterOptions} from './write_pipeline.js';

/** The purge records in the object store, one object per purge, by hash only. */
export const PURGE_PREFIX = 'purges/';
const TEAM_MEMORY_PURGE_ID = /^tp-[0-9a-f]{24}$/u;
const purgeKey = (id: string) => `${PURGE_PREFIX}${id}.json`;

/** A new purge fails without an effect when the backlog of its share does not reach Git in this time. */
const DRAIN_TIMEOUT_MILLISECONDS = 60_000;
/** Readers get this time to apply the feed records before the cleanup deletes them. */
const READER_GRACE_MILLISECONDS = 5000;
const RETRY_MILLISECONDS = 1000;
const MAX_RETRY_MILLISECONDS = 60_000;
/** The remote head can move this many times in a row before the purge waits between its tries. */
const MAX_QUICK_LEASE_RETRIES = 5;
/** A rewrite of the history that fails this many times in one run is given up; the purge then deletes with a commit. */
const MAX_REWRITE_TRIES = 5;
/** A purged version that comes back is purged again at most once in this time for each path. */
const REPURGE_INTERVAL_MILLISECONDS = 60 * 60 * 1000;
/** The commit messages of a purge name no path. */
const PURGE_MESSAGE = 'cloud: purge a memory';

const REASON = /^[^\p{Cc}]{1,200}$/u;

export interface TeamMemoryPurgeTuning {
  readonly purgeDrainTimeoutMilliseconds: number;
  readonly purgeReaderGraceMilliseconds: number;
}

/** A memory that a purge names by hash, with its URI; a durable memory has its share and path. */
export interface TeamMemoryPurgeCandidate {
  readonly uri: string;
  readonly share?: string;
  readonly path?: string;
}

export interface TeamMemoryPurgeStarted {
  readonly id: string;
  readonly otherPaths?: readonly string[];
  /** The other refs of the clone could not be read, so `otherPaths` names only paths of the share branch. */
  readonly otherRefsUnread?: boolean;
}

/** Why the writer refused a purge, as a bounded code. */
export type TeamMemoryPurgeRefusalCode =
  | 'ambiguous-path'
  | 'invalid-reason'
  | 'invalid-target'
  | 'not-found'
  | 'pending-restores'
  | 'purge-running'
  | 'share-not-ready'
  | 'store-unavailable';

export class TeamMemoryPurgeRefused extends Schema.TaggedError<
  TeamMemoryPurgeRefused,
  {readonly brand: unique symbol}
>()('TeamMemoryPurgeRefused', {code: Schema.String, message: Schema.String}) {}

/** What an operator does when the config names another remote for a share. It names no address. */
const REMOTE_CHANGED_HINT =
  'If both addresses name the same repository, set remote in the config to the exact origin address of the clone, which this command prints in the writer: git -C <worktree of the share> config --get remote.origin.url. If the share moved to another repository, start the writer on a new volume.';

const refuse = (code: TeamMemoryPurgeRefusalCode, message: string) => TeamMemoryPurgeRefused.make({code, message});

/** A purge step failed. The message is a fixed code, as in `PurgeGitError`. */
class PurgeStepError extends Schema.TaggedError<PurgeStepError, {readonly brand: unique symbol}>()('PurgeStepError', {
  message: Schema.String,
}) {}
const stepFailed = (code: string) => PurgeStepError.make({message: code});

export type TeamMemoryPurgeStepState = 'done' | 'failed' | 'not-needed' | 'pending' | 'rejected';

/** The answer of `serve admin purge-status`: hashes and codes only. */
export interface TeamMemoryPurgeStatus {
  readonly id: string;
  readonly kind: TeamMemoryPurgeRecord['kind'];
  readonly state: 'failed' | 'partial' | 'running' | 'success' | 'waiting';
  readonly trigger: TeamMemoryPurgeRecord['trigger'];
  readonly uriHash: string;
  readonly startedAt: number;
  readonly steps: Readonly<Record<'clean' | 'delete' | 'drain' | 'objects' | 'push', TeamMemoryPurgeStepState>>;
  readonly share?: string;
  readonly waitingFor?: TeamMemoryPurgeWait;
  /** The code of the failure that the purge tries again after, or that it failed with; the writer log has it too. */
  readonly lastFailure?: string;
  readonly hint?: string;
  /** The proposal branches that the purge deleted; the author of each other memory can propose it again. */
  readonly deletedProposals?: readonly string[];
  /** The proposal branches that the server had to delete or move, but could not. */
  readonly undeletedProposals?: readonly string[];
  /** What the purge cannot remove, once it ended. */
  readonly limits?: readonly string[];
}

const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(TeamMemoryPurgeRecordSchema));

/**
 * One record from its journal copy and its object store copy. The journal decides the steps, also when the object store
 * names more of them: those can be the steps of a lost volume. Only an ended copy wins over one that did not end. The
 * versions are united.
 */
const mergeRecords = (journaled: TeamMemoryPurgeRecord, stored: TeamMemoryPurgeRecord): TeamMemoryPurgeRecord => {
  const ahead = journaled.outcome === undefined && stored.outcome !== undefined ? stored : journaled;
  const other = ahead === journaled ? stored : journaled;
  return {
    ...ahead,
    entries: EffectArray.map(ahead.entries, entry => ({
      ...entry,
      versions: mergeSharePurgedVersions(
        entry.versions,
        EffectArray.flatMap(other.entries, known => (known.pathHash === entry.pathHash ? known.versions : [])),
      ),
    })),
  };
};

/**
 * Reads the purge records of the journal and of the object store, before volume recovery and before the writer. On a
 * new volume, or while a volume recovery is not finished, the object store is the only place that knows every purge,
 * so a failed read there fails the start: the writer never restores a memory that it cannot check. On a volume with
 * its journal, a failed read is only logged, because the journal has the same records. `importInto` adds the records
 * that a new journal lacks. Their local steps run again, because the new volume did not do them. Recovery already left
 * the purged versions of a handoff out, and it kept a handoff that was written after the purge, so from then on such a
 * purge names only its known versions.
 */
export const loadTeamMemoryPurges = Effect.fnUntraced(function* (
  home: string,
  objectStore: TeamMemoryObjectStore,
  recoveryFile: readonly string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const registry = yield* makeTeamMemoryPurgeRegistry;
  const hasJournal = yield* fs.exists(path.join(home, ...TEAM_MEMORY_WRITE_JOURNAL_PATH));
  const required = !hasJournal || (yield* fs.exists(path.join(home, ...recoveryFile)));
  const records = new Map<string, TeamMemoryPurgeRecord>();
  const add = (record: TeamMemoryPurgeRecord) => {
    const known = records.get(record.id);
    records.set(record.id, known === undefined ? record : mergeRecords(known, record));
  };
  if (hasJournal) for (const record of (yield* makeTeamMemoryWriteJournal(home)).purges()) add(record);
  yield* Effect.gen(function* () {
    for (const key of yield* objectStore.list(PURGE_PREFIX)) {
      const bytes = yield* objectStore.get(key);
      const record = bytes === undefined ? Option.none() : decodeRecord(new TextDecoder().decode(bytes));
      if (Option.isNone(record)) return yield* stepFailed('purge-record-unreadable');
      add(record.value);
    }
  }).pipe(
    Effect.catch(error =>
      required
        ? Effect.fail(
            stepFailed(
              'The purge records in the object store cannot be read, so volume recovery could restore a purged memory. The writer does not start. Check the object store.',
            ),
          )
        : Effect.logError('Team memory: the purge records in the object store cannot be read; the journal is used.', {
            error: errorCode(error),
          }),
    ),
  );
  for (const record of records.values()) {
    registry.set(record);
    registry.arm(record.id);
  }
  const importInto = (journal: TeamMemoryWriteJournal) =>
    Effect.gen(function* () {
      const known = new Set(EffectArray.map(journal.purges(), record => record.id));
      for (const record of registry.all()) {
        if (known.has(record.id)) continue;
        const {sequence: _sequence, ...rest} = record;
        const imported: TeamMemoryPurgeRecord =
          record.outcome === undefined
            ? {
                ...rest,
                done: EffectArray.filter(record.done, step => step === 'pushed'),
                ...(record.kind === 'handoff' ? {mode: 'versions' as const} : {}),
              }
            : record;
        yield* journal.recordPurge(imported);
        registry.set(imported);
      }
    });
  return {importInto, registry};
});

/** The code of a failure for a log line: never its message, which can name a path or a URI. */
function errorCode(error: unknown): string {
  if (Schema.is(PurgeGitError)(error) || Schema.is(PurgeStepError)(error) || Schema.is(IndexCompactionError)(error))
    return error.message;
  if (Predicate.isString(error)) return /^[a-z-]{1,60}$/u.test(error) ? error : 'internal';
  return Predicate.isObject(error) && Predicate.isString(error._tag) ? error._tag : 'internal';
}

export interface TeamMemoryPurgesOptions {
  readonly runtime: TeamMemoryWriterOptions['runtime'];
  readonly objectStore: TeamMemoryObjectStore;
  readonly writer: TeamMemoryWriter;
  readonly recovery: {
    readonly pendingCount: () => number;
    readonly forgetPurged: Effect.Effect<void, unknown, FileSystem.FileSystem | Path.Path>;
    readonly purged: () => readonly TeamMemoryPurgeCandidate[];
  };
  readonly snapshots: Pick<Effect.Success<ReturnType<typeof makeTeamMemorySnapshots>>, 'publishAndForget'>;
  readonly metrics: Pick<TeamMemoryMetrics, 'purge'>;
  /** The configured shares; `undefined` until the writer knows them. */
  readonly configured: () => ReadonlySet<string> | undefined;
  /** True when the config names another remote for a share than the `origin` of its clone, which a purge rewrites. */
  readonly remoteChanged: (lane: Pick<Lane, 'share' | 'worktree'>) => Effect.Effect<boolean>;
  readonly tuning?: Partial<TeamMemoryPurgeTuning>;
}

type Services =
  | Effect.Services<ReturnType<typeof readWorktreeMemoryFile>>
  | Effect.Services<ReturnType<typeof loadRecallIndexData>>
  | Effect.Services<ReturnType<typeof expireRecallIndexValidation>>
  | FileSystem.FileSystem
  | Path.Path
  | ResourceStore
  | SecureRandom.SecureRandom
  | SystemInfo;

/**
 * The purge of a memory from every store of the writer (A-PURGE). The order keeps it safe at every crash:
 *
 * 1. The intent goes to the object store and to the journal, by hash only, before any step that destroys something.
 * 2. Durable only: the share refuses writes and refreshes, and its backlog drains to Git. When it does not drain in
 *    time, the purge fails and changed nothing. Then the purge holds the share.
 * 3. In the share lock, the memory leaves the store, its conflict records and the restore files, and the journal gets
 *    a `remote` (or `handoff`) delete. From here on, `TeamMemoryPurgeRegistry.isPurged` keeps the Git version out of the
 *    store, the feed, the snapshots and the conflict records, so the feed record has no body.
 * 4. Durable only: fetch; in the lock, rewrite the history and commit the tombstone; outside it, push with a lease on
 *    the fetched head. A moved head starts again with the fetch. A rule that rejects the push falls back to a normal
 *    deletion. An unreachable remote waits. Then the proposal branches of the remote follow the new history, the old
 *    objects leave the clone, and the share is released.
 * 5. When no volume recovery entry waits: compact the indexes, publish snapshot S, and delete what is older.
 *
 * Each step is idempotent and recorded after it ran, so `resume` runs an unfinished purge again from its record.
 */
export const makeTeamMemoryPurges = Effect.fnUntraced(function* (options: TeamMemoryPurgesOptions) {
  const {objectStore, recovery, runtime, snapshots, writer} = options;
  const {journal, purges: registry} = writer;
  const {conflicts, indexBatch, proposals, reconciler} = writer.purgeAccess;
  const git = reconciler.purgeGit;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const store = yield* ResourceStore;
  const services = yield* Effect.context<Services>();
  const scope = yield* Effect.scope;
  const location = {account: runtime.account, home: runtime.agentContextHome, user: runtime.user};
  const drainTimeout = options.tuning?.purgeDrainTimeoutMilliseconds ?? DRAIN_TIMEOUT_MILLISECONDS;
  const readerGrace = options.tuning?.purgeReaderGraceMilliseconds ?? READER_GRACE_MILLISECONDS;
  const starting = yield* Semaphore.make(1);
  /** The wake queue of each running purge. */
  const running = new Map<string, Queue.Queue<void>>();
  /** The reason of each purge of this run; the stores never get it, so it is unknown after a restart. */
  const reasons = new Map<string, string>();
  /** What the drain of each purge of this run last failed with; the status of a failed purge names it. */
  const drainFailures = new Map<string, string>();
  /** The path of each purge of this run; a resumed purge finds it again by its hash. */
  const knownPaths = new Map<string, readonly string[]>();

  const readStored = (uri: string) => Effect.map(store.read(location, uri).pipe(Effect.option), Option.getOrUndefined);
  const listStored = (root: string) =>
    store.list(location, root, {recursive: true}).pipe(
      Effect.catchTag('ResourceNotFound', () => Effect.succeed([])),
      Effect.map(entries => EffectArray.flatMap(entries, entry => (entry.type === 'file' ? [entry.uri] : []))),
    );
  const entryOf = (record: TeamMemoryPurgeRecord, pathHash: string) =>
    EffectArray.findFirst(record.entries, entry => entry.pathHash === pathHash).pipe(Option.getOrUndefined);
  const holds = (record: TeamMemoryPurgeRecord, pathHash: string, content: string | Uint8Array) => {
    const entry = entryOf(record, pathHash);
    if (entry === undefined) return false;
    if (record.mode === 'path') return true;
    const digest = sharePurgeFileDigest(content);
    return EffectArray.some(entry.versions, version => version.fileDigest === digest);
  };
  const withVersions = (
    record: TeamMemoryPurgeRecord,
    found: ReadonlyMap<string, readonly SharePurgedVersion[]>,
  ): TeamMemoryPurgeRecord => ({
    ...record,
    entries: EffectArray.map(record.entries, entry => ({
      ...entry,
      versions: mergeSharePurgedVersions(entry.versions, found.get(entry.pathHash) ?? []),
    })),
  });
  const withStep = (record: TeamMemoryPurgeRecord, ...steps: TeamMemoryPurgeRecord['done']): TeamMemoryPurgeRecord => ({
    ...record,
    done: EffectArray.dedupe([...record.done, ...steps]),
  });

  /** Journals a record and takes it over; it uses no network, so it can run in the share lock. */
  const note = (record: TeamMemoryPurgeRecord) =>
    Effect.as(
      Effect.andThen(
        journal.recordPurge(record),
        Effect.sync(() => registry.set(record)),
      ),
      record,
    );
  const upload = (record: TeamMemoryPurgeRecord) =>
    objectStore.put(purgeKey(record.id), new TextEncoder().encode(JSON.stringify(record)));
  /** The current record of a purge; a purge that runs always has one. */
  const recordOf = (id: string) =>
    Effect.suspend(() => {
      const record = registry.get(id);
      return record === undefined ? Effect.die(new Error('A running purge has no record.')) : Effect.succeed(record);
    });

  /** The result of a step, or the code of its failure or defect. An interrupt of this fiber ends it all the same. */
  const attempt = <A, E, R>(step: Effect.Effect<A, E, R>) =>
    step.pipe(
      Effect.map(value => ({ok: true as const, value})),
      Effect.catchCause(cause => Effect.succeed({error: Cause.squash(cause), ok: false as const})),
    );

  /**
   * Runs a step until it succeeds. A failure is logged by its code, and the status names what the purge waits for. A
   * wake, such as a served share or an operator retry, ends the wait.
   */
  const untilDone = <A, E, R>(
    id: string,
    step: Effect.Effect<A, E, R>,
    waitFor: (error: unknown) => TeamMemoryPurgeWait = () => 'retry',
    wake: Queue.Dequeue<void> | undefined = running.get(id),
  ) =>
    Effect.gen(function* () {
      let wait = RETRY_MILLISECONDS;
      for (;;) {
        const result = yield* attempt(step);
        if (result.ok) {
          registry.wait(id, undefined);
          return result.value;
        }
        const code = errorCode(result.error);
        registry.wait(id, waitFor(result.error), code);
        yield* Effect.logWarning(`Team memory purge ${id} waits and tries again: ${code}.`);
        yield* wake === undefined ? Effect.sleep(wait) : Effect.timeoutOption(Queue.take(wake), wait);
        wait = Math.min(wait * 2, MAX_RETRY_MILLISECONDS);
      }
    });
  const save = (id: string) => untilDone(id, Effect.flatMap(recordOf(id), upload), () => 'object-store');

  /** Waits until `ready` is true; `wake` and a slow poll check it again. */
  const until = (id: string, reason: TeamMemoryPurgeWait, ready: () => boolean) =>
    Effect.gen(function* () {
      const wake = running.get(id);
      while (!ready()) {
        registry.wait(id, reason);
        yield* wake === undefined
          ? Effect.sleep(RETRY_MILLISECONDS)
          : Effect.timeoutOption(Queue.take(wake), RETRY_MILLISECONDS);
      }
      registry.wait(id, undefined);
    });

  /** Every journaled path or handoff URI that a record names by hash. */
  const journaled = (record: TeamMemoryPurgeRecord) =>
    Effect.map(journal.readFrom(0), read =>
      EffectArray.flatMap(read.lines, line => {
        if (line.type !== 'write') return [];
        if (record.kind === 'handoff') return line.kind === 'handoff' ? [line.uri] : [];
        return line.share === record.share && line.path !== undefined ? [line.path] : [];
      }),
    );

  /**
   * The local deletion of a durable memory, in the share lock when the share is served. The versions that it finds go
   * to the record before the copy that has them is removed.
   */
  const deleteDurable = (id: string, share: string, lane: Lane | undefined) => {
    const work = Effect.gen(function* () {
      const root = cursorCloudMemoryRoot(runtime.user, share);
      const start = yield* recordOf(id);
      if (start.done.includes('deleted')) return undefined;
      const restored = new Set(
        EffectArray.flatMap(recovery.purged(), entry =>
          entry.share === share && entry.path !== undefined ? [entry.path] : [],
        ),
      );
      const paths = EffectArray.filter(
        EffectArray.dedupe([
          ...EffectArray.map(yield* listStored(`${root}/${OWNED_MEMORY_DIRECTORY}`), uri =>
            EffectString.slice(root.length + 1)(uri),
          ),
          ...(yield* journaled(start)),
          ...restored,
          ...(knownPaths.get(id) ?? []),
        ]),
        file => OWNED_MEMORY_PATH.test(file) && entryOf(start, sharePurgePathHash(file)) !== undefined,
      );
      const removed: string[] = [];
      const found = new Map<string, readonly SharePurgedVersion[]>();
      for (const file of paths) {
        const uri = `${root}/${file}`;
        const pathHash = sharePurgePathHash(file);
        const stored = yield* readStored(uri);
        if (stored === undefined || !holds(start, pathHash, stored)) continue;
        removed.push(file);
        found.set(pathHash, [sharePurgedVersion(uri, stored)]);
      }
      if (found.size > 0) yield* note(withVersions(yield* recordOf(id), found));
      for (const file of removed) yield* reconciler.removeStored(`${root}/${file}`);
      const resolved = yield* conflicts.purge(share, record => isPurgedConflict(start, record));
      yield* journal.markResolved(share, resolved);
      yield* recovery.forgetPurged;
      const journaledDeletes = EffectArray.filter(
        paths,
        file => start.mode === 'path' || removed.includes(file) || restored.has(file),
      );
      const records = yield* journal.appendMany(
        EffectArray.map(journaledDeletes, file => ({
          committed: false,
          kind: 'remote' as const,
          path: file,
          share,
          uri: `${root}/${file}`,
        })),
      );
      const sequence = records[0]?.sequence;
      yield* note({...withStep(yield* recordOf(id), 'deleted'), ...(sequence === undefined ? {} : {sequence})});
      return sequence === undefined
        ? undefined
        : {sequence, uris: EffectArray.map(journaledDeletes, file => `${root}/${file}`)};
    }).pipe(Effect.provideContext(services));
    return Effect.gen(function* () {
      const batch = yield* lane === undefined ? work : lane.lock(work);
      if (batch !== undefined) yield* indexBatch(batch.sequence, batch.uris);
    });
  };

  const isPurgedConflict = (record: TeamMemoryPurgeRecord, conflict: TeamMemoryServerConflict) => {
    const pathHash = sharePurgePathHash(conflict.relativePath);
    return EffectArray.some([conflict.localContent ?? '', conflict.sharedContent ?? ''], content =>
      holds(record, pathHash, content),
    );
  };

  /**
   * The deletion of a handoff, in its memory URI locks, as a cleanup step does it. Handoff writes go on during a purge,
   * so a version that was written after the purge began, and that it does not name, is a new handoff and stays.
   */
  const deleteHandoff = (id: string) =>
    Effect.gen(function* () {
      const start = yield* recordOf(id);
      if (start.done.includes('deleted')) return;
      const stored = yield* listStored(teamMemoryHandoffsRoot(runtime.user));
      const restored = new Set(EffectArray.map(recovery.purged(), entry => entry.uri));
      const isOlder = (uri: string) =>
        start.mode === 'path' && (journal.lastWriteForUri(uri)?.at ?? start.startedAt) <= start.startedAt;
      const uris = EffectArray.filter(
        EffectArray.dedupe([...stored, ...(yield* journaled(start)), ...restored, ...(knownPaths.get(id) ?? [])]),
        uri => isTeamMemoryHandoffUri(runtime.user, uri) && entryOf(start, sharePurgePathHash(uri)) !== undefined,
      );
      yield* withMemoryUriLocks(
        fs,
        runtime.agentContextHome,
        uris,
        Effect.gen(function* () {
          const found = new Map<string, readonly SharePurgedVersion[]>();
          const removed: string[] = [];
          for (const uri of uris) {
            const content = yield* readStored(uri);
            if (content === undefined) {
              if (restored.has(uri) || isOlder(uri)) removed.push(uri);
              continue;
            }
            const version = sharePurgedVersion(uri, content);
            const pathHash = sharePurgePathHash(uri);
            const named = EffectArray.some(
              entryOf(start, pathHash)?.versions ?? [],
              known => known.fileDigest === version.fileDigest,
            );
            if (!named && !isOlder(uri)) continue;
            removed.push(uri);
            found.set(pathHash, [version]);
          }
          if (found.size > 0) yield* note(withVersions(yield* recordOf(id), found));
          yield* writer.markHandoffsPending(removed);
          for (const uri of removed)
            yield* store.remove(location, uri).pipe(Effect.catchTag('ResourceNotFound', () => Effect.void));
          // A batch that names no URI would clear the pending URIs of other handoffs.
          if (removed.length > 0) yield* writer.journalHandoffChanges(removed);
          yield* note({...withStep(yield* recordOf(id), 'deleted'), sequence: journal.lastSequence()});
        }),
      );
    }).pipe(Effect.provideContext(services));

  const gitRun = (lane: Lane, args: readonly string[]) => git.run(lane.worktree, args, 'git-commit-failed');

  /**
   * The tombstone file of a commit, which anyone who pushes to the share can write: a missing or damaged file, a
   * directory or a file that is too large gives no tombstone, and never stops a purge.
   */
  const tombstonesAt = (lane: Lane, revision: string) =>
    Effect.gen(function* () {
      const object = `${revision}:${SHARE_PURGE_TOMBSTONE_FILE}`;
      const size = parseGitCount(yield* writer.purgeAccess.git.run(lane.worktree, ['cat-file', '-s', object]));
      if (size === undefined || size > MAX_SHARE_PURGE_TOMBSTONE_BYTES) return [];
      const shown = yield* writer.purgeAccess.git.run(lane.worktree, ['cat-file', 'blob', object]);
      return shown.exitCode === 0 ? (decodeSharePurgeTombstones(shown.stdout) ?? []) : [];
    }).pipe(Effect.orElseSucceed((): readonly SharePurgeTombstone[] => []));

  /**
   * The tombstone file that a purge commits: what the file had, and every tombstone of the recorded purges of the
   * share, also when someone removed or damaged the file. A record decides the purge time and the pending rewrite of
   * its path.
   */
  const tombstoneFileOf = (lane: Lane, known: readonly SharePurgeTombstone[]) => {
    const recorded = registry.tombstones(lane.share);
    const hashes = new Set(EffectArray.map(recorded, entry => entry.pathHash));
    return mergeSharePurgeTombstones(
      EffectArray.map(known, entry =>
        hashes.has(entry.pathHash) ? {pathHash: entry.pathHash, purgedAt: 0, versions: entry.versions} : entry,
      ),
      recorded,
    );
  };

  /**
   * Writes and stages the tombstone file, and commits the staged files when there are any. The index gets the file as a
   * blob with exactly these bytes, and the commit is made from the index alone, so nothing in the repository, such as an
   * attribute, an ignore rule or a submodule, can change or stop it.
   */
  const commitTombstones = (lane: Lane, entries: readonly SharePurgeTombstone[]) =>
    Effect.gen(function* () {
      const file = path.join(lane.worktree, SHARE_PURGE_TOMBSTONE_FILE);
      // Anyone who pushes to the share can make the file a link, which a write must never follow, or a directory.
      yield* fs.remove(file, {force: true, recursive: true});
      const text = encodeSharePurgeTombstones(entries);
      yield* fs.writeFileString(file, text);
      const hashed = yield* writer.purgeAccess.git.run(
        lane.worktree,
        ['hash-object', '-w', '--stdin', '--no-filters'],
        text,
      );
      const blob = parseGitSha(hashed);
      if (blob === undefined) return yield* stepFailed('git-commit-failed');
      yield* gitRun(lane, [
        'update-index',
        '--add',
        '--replace',
        '--cacheinfo',
        `100644,${blob},${SHARE_PURGE_TOMBSTONE_FILE}`,
      ]);
      const staged = yield* writer.purgeAccess.git.run(lane.worktree, ['diff', '--cached', '--quiet', 'HEAD']);
      if (staged.exitCode !== 0) {
        const tree = parseGitSha(yield* gitRun(lane, ['write-tree']));
        if (tree === undefined) return yield* stepFailed('git-commit-failed');
        const commit = parseGitSha(yield* gitRun(lane, ['commit-tree', tree, '-p', 'HEAD', '-m', PURGE_MESSAGE]));
        if (commit === undefined) return yield* stepFailed('git-commit-failed');
        yield* gitRun(lane, ['update-ref', 'HEAD', commit]);
      }
      const head = yield* git.resolve(lane.worktree, 'HEAD');
      return head === undefined ? yield* stepFailed('git-head-unknown') : head;
    });

  /**
   * In the share lock, after HEAD moved: removes what an interrupted write left in the worktree for a purged path, such
   * as an untracked file or its temporary copy. A version that HEAD has stays.
   */
  const removeLeftovers = (lane: Lane, targets: readonly PurgeGitTarget[]) =>
    Effect.gen(function* () {
      for (const target of targets) {
        const file = path.join(lane.worktree, target.path);
        const directory = path.dirname(file);
        for (const entry of yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => [] as string[])))
          if (EffectString.startsWith(`${path.basename(file)}.`)(entry) && EffectString.endsWith('.tmp')(entry))
            yield* fs.remove(path.join(directory, entry), {force: true});
        const content = yield* fs.readFile(file).pipe(Effect.option);
        if (Option.isNone(content)) continue;
        if (target.mode === 'versions' && !target.digests.has(sharePurgeFileDigest(content.value))) continue;
        yield* fs.remove(file, {force: true});
        if ((yield* reconciler.showAt(lane, 'HEAD', target.path)) !== undefined)
          yield* gitRun(lane, ['checkout', 'HEAD', '--', target.path]);
      }
    });

  /**
   * What a rewrite of `base` removes: the purged path, and each path whose rewrite still waits. A resumed purge finds
   * the path by its hash, also when only another ref of the remote still has it; without `readable`, only the files of
   * `base` are looked at. `refsUnread` is true when another ref could not be read and the path of a hash is still unknown.
   * Only a purge record names a target: the tombstone file of the share only tells that the remote has the deletion of
   * this purge already, by its start time.
   */
  const targetsAt = (lane: Lane, record: TeamMemoryPurgeRecord, base: string, readable: boolean) =>
    Effect.gen(function* () {
      const known = yield* tombstonesAt(lane, base);
      const recorded = registry.tombstones(lane.share);
      const paths = new Set(knownPaths.get(record.id) ?? []);
      let refsUnread = false;
      if (readable) {
        const read = yield* git.withOwnAlone(git.withFetchedRefs(base), revisions =>
          git.changes(lane.worktree, revisions, [OWNED_MEMORY_DIRECTORY]),
        );
        for (const change of read.value) paths.add(change.path);
        const found = new Set(EffectArray.map([...paths], sharePurgePathHash));
        refsUnread =
          read.refsUnread &&
          EffectArray.some(
            [...record.entries, ...EffectArray.filter(recorded, entry => entry.pendingRewrite !== undefined)],
            entry => !found.has(entry.pathHash),
          );
      } else for (const file of yield* git.files(lane.worktree, base, OWNED_MEMORY_DIRECTORY)) paths.add(file);
      const targets: PurgeGitTarget[] = [];
      for (const file of paths) {
        const pathHash = sharePurgePathHash(file);
        const own = entryOf(record, pathHash);
        const tombstone = EffectArray.findFirst(recorded, entry => entry.pathHash === pathHash).pipe(
          Option.getOrUndefined,
        );
        const waiting = tombstone?.pendingRewrite;
        if (own === undefined && waiting === undefined) continue;
        // The remote has the tombstone of this purge already: a later version at the path is a new memory.
        const pushed = EffectArray.some(
          known,
          entry => entry.pathHash === pathHash && entry.purgedAt === record.startedAt,
        );
        targets.push({
          digests: new Set(
            EffectArray.map(
              mergeSharePurgedVersions(own?.versions ?? [], tombstone?.versions ?? []),
              version => version.fileDigest,
            ),
          ),
          mode: own !== undefined && record.mode === 'path' && !pushed ? 'path' : 'versions',
          path: file,
          uri: `${lane.root}/${file}`,
          ...(waiting === undefined ? {} : {onto: waiting.onto}),
        });
      }
      return {known, refsUnread, targets};
    });

  /**
   * Moves HEAD of a share and keeps the uncommitted files of other memories. Git wins over one that it changed, as in a
   * rebase, so that version becomes a conflict record before HEAD moves; any other file goes back into the worktree.
   */
  const moveHead = (lane: Lane, commit: string, targets: readonly PurgeGitTarget[]) =>
    git.moveHead(lane, commit, (file, content) =>
      Effect.gen(function* () {
        if (
          file === SHARE_PURGE_TOMBSTONE_FILE ||
          EffectArray.some(
            targets,
            target =>
              target.path === file && (target.mode === 'path' || target.digests.has(sharePurgeFileDigest(content))),
          )
        )
          return 'purged';
        if (!OWNED_MEMORY_PATH.test(file)) return 'returns';
        yield* reconciler.recordLostVersion(
          lane,
          file,
          new TextDecoder().decode(content),
          yield* reconciler.showAt(lane, commit, file),
          undefined,
        );
        return 'saved';
      }).pipe(Effect.provideContext(services)),
    );

  /**
   * In the share lock: finds what the purge removes from the fetched head `base`, and notes every version that the
   * history or another ref holds, before any push can hide one. A history that is not `readable` adds no version.
   */
  const findTargets = (lane: Lane, id: string, base: string, readable: boolean) =>
    lane.lock(
      Effect.gen(function* () {
        const {known, refsUnread, targets} = yield* targetsAt(lane, yield* recordOf(id), base, readable);
        const current = yield* recordOf(id);
        const bases = EffectArray.dedupe([...(current.bases ?? []), base]);
        if (!readable) {
          yield* note({...current, bases, refsUnread: true});
          return {known, targets};
        }
        const held = yield* git.heldVersions(lane.worktree, base, targets);
        const versions = new Map(
          EffectArray.map([...held.versions], ([file, found]) => [sharePurgePathHash(file), found] as const),
        );
        const record = withVersions(current, versions);
        yield* note({
          ...record,
          bases,
          blobs: EffectArray.union(record.blobs ?? [], held.blobs),
          ...(held.tooLarge ? {tooLarge: true} : {}),
          ...(refsUnread || held.refsUnread ? {refsUnread: true} : {}),
        });
        return {known, targets};
      }).pipe(Effect.provideContext(services)),
    );

  /**
   * In the share lock: rewrites the fetched head `base` without the purged versions, and commits the tombstone on it.
   * The store sync marker is durable before HEAD moves, so the store follows the other changes of the remote later,
   * also after a crash. The old commits stay in the clone until the remote has the new ones.
   */
  const rewriteOnto = (lane: Lane, base: string, {known, targets}: Effect.Success<ReturnType<typeof findTargets>>) =>
    lane.lock(
      Effect.gen(function* () {
        const rewrite = yield* git.rewrite(lane.worktree, base, targets);
        yield* followLater(lane);
        yield* moveHead(lane, rewrite.tip, targets);
        yield* removeLeftovers(lane, targets);
        // The rewrite removed what a recorded purge left pending, so no such marker is left.
        const rewritten = new Set(EffectArray.map(registry.tombstones(lane.share), entry => entry.pathHash));
        const tip = yield* commitTombstones(
          lane,
          EffectArray.map(tombstoneFileOf(lane, known), ({pendingRewrite, ...entry}) =>
            pendingRewrite === undefined || rewritten.has(entry.pathHash) ? entry : {...entry, pendingRewrite},
          ),
        );
        return {rewritten: rewrite.rewritten, tip};
      }).pipe(Effect.provideContext(services)),
    );

  /**
   * Makes the store sync marker durable from the current HEAD; a marker that is set keeps its start. An `ingested`
   * marker only journals the files of HEAD, so it becomes a full follow: the store lacks what the new HEAD brings.
   */
  const followLater = (lane: Lane) =>
    Effect.gen(function* () {
      const marker = lane.storeSync;
      if (marker !== undefined && marker.ingested !== true) return;
      yield* reconciler.setMarker(lane, {
        capture: undefined,
        from: marker === undefined ? yield* git.resolve(lane.worktree, 'HEAD') : undefined,
        since: marker?.since ?? (yield* Clock.currentTimeMillis),
      });
    });

  /**
   * The fallback of a rejected forced push, or of a history that cannot be rewritten (`failure`), in one share lock
   * section: HEAD goes back to the remote head `base`, and one commit deletes the file and adds the tombstone. After a
   * rejected push, it brings back the last good version, which `rewritten` has. The record and the tombstone name
   * `base`, so the versions in the history up to it are known and start no new purge.
   */
  const deleteOnto = (
    lane: Lane,
    id: string,
    base: string,
    {known, targets}: Effect.Success<ReturnType<typeof findTargets>>,
    from: {readonly failure: string} | {readonly rewritten: string},
  ) =>
    lane.lock(
      Effect.gen(function* () {
        const {rewriteFailure: _failure, ...record} = yield* recordOf(id);
        yield* note({
          ...record,
          onto: base,
          remains: 'pending-rewrite',
          ...('failure' in from ? {rewriteFailure: from.failure} : {}),
        });
        yield* followLater(lane);
        yield* moveHead(lane, base, targets);
        for (const target of targets) {
          const file = path.join(lane.worktree, target.path);
          if ('rewritten' in from) {
            const object = `${from.rewritten}:${target.path}`;
            const good = yield* writer.purgeAccess.git.run(lane.worktree, ['cat-file', '-e', object]);
            if (good.exitCode === 0) {
              yield* gitRun(lane, ['checkout', from.rewritten, '--', target.path]);
              continue;
            }
          } else if (target.mode === 'versions') {
            const content = yield* fs.readFile(file).pipe(Effect.option);
            if (!Option.exists(content, bytes => target.digests.has(sharePurgeFileDigest(bytes)))) continue;
          }
          const tracked = yield* gitRun(lane, ['ls-files', '--', target.path]);
          if (tracked.stdout === '') continue;
          // Not `git rm`, which reads `.gitmodules` for a submodule at the path.
          yield* gitRun(lane, ['update-index', '--force-remove', '--', target.path]);
          yield* fs.remove(file, {force: true, recursive: true});
        }
        yield* removeLeftovers(
          lane,
          EffectArray.filter(targets, target => target.mode === 'path'),
        );
        return yield* commitTombstones(lane, tombstoneFileOf(lane, known));
      }).pipe(Effect.provideContext(services)),
    );

  /**
   * One try of the Git step: fetch, rewrite in the lock, push outside it. `moved` says that the remote head moved, so
   * the next try starts at once. When the history could not be read or rewritten `MAX_REWRITE_TRIES` times, which
   * `tries` counts, the purge takes the same way as after a forced push that a rule rejects, so it never holds the
   * share for good. Any other failure, such as an unreachable remote, keeps the purge as it is.
   */
  const pushOnce = (lane: Lane, branch: string, id: string, tries: {failed: number}) =>
    Effect.gen(function* () {
      if (lane.permanentFailure !== undefined) return yield* stepFailed('share-not-usable');
      const {head: base, unproved} = yield* git.fetch(lane, branch);
      const current = yield* recordOf(id);
      // The config can name another remote since the purge began. Only a purge that this remote has already goes on.
      if (
        !current.done.includes('pushed') &&
        (yield* options.remoteChanged(lane)) &&
        !EffectArray.some(
          yield* tombstonesAt(lane, base),
          known => known.purgedAt === current.startedAt && entryOf(current, known.pathHash) !== undefined,
        )
      )
        return yield* stepFailed('share-remote-changed');
      // A ref that this fetch did not get can be gone at the next one, and then nobody knows what it held.
      if (unproved > 0) yield* note({...current, refsUnread: true});
      const giveUp = (error: unknown) =>
        Effect.suspend(() => {
          tries.failed += 1;
          const failure = errorCode(error);
          return tries.failed < MAX_REWRITE_TRIES ? Effect.fail(stepFailed(failure)) : Effect.succeed({failure});
        });
      let from: Parameters<typeof deleteOnto>[4] | undefined;
      const read = yield* attempt(findTargets(lane, id, base, true));
      if (!read.ok) from = yield* giveUp(read.error);
      const found = read.ok ? read.value : yield* findTargets(lane, id, base, false);
      // The object store knows every purged version before the remote loses it.
      yield* Effect.flatMap(recordOf(id), upload).pipe(Effect.mapError(() => stepFailed('object-store-unavailable')));
      if (from === undefined) {
        const rewrite = yield* attempt(rewriteOnto(lane, base, found));
        if (!rewrite.ok) from = yield* giveUp(rewrite.error);
        else {
          const {rewritten, tip} = rewrite.value;
          const outcome =
            tip === base
              ? 'ok'
              : yield* rewritten ? git.pushRewritten(lane, branch, tip, base) : git.pushForward(lane, branch, tip);
          if (outcome === 'ok') return {_tag: 'pushed' as const};
          if (outcome === 'lease') return {_tag: 'moved' as const};
          if (outcome !== 'rule' || !rewritten) return yield* stepFailed('git-remote-unavailable');
          from = {rewritten: tip};
        }
      }
      yield* Effect.logError(
        `Team memory share ${lane.share}: ${'failure' in from ? `the Git history could not be rewritten for purge ${id} (${from.failure})` : `the remote rejected the forced push of purge ${id} by a rule`}; the purge deletes the memory with a normal commit, and its old versions stay in the Git history.`,
      );
      const deletion = yield* deleteOnto(lane, id, base, found, from);
      const forwarded = yield* git.pushForward(lane, branch, deletion);
      if (forwarded === 'ok') return {_tag: 'deleted' as const};
      if (forwarded === 'lease') return {_tag: 'moved' as const};
      return yield* stepFailed('git-remote-unavailable');
    });

  const waitForRemote = (error: unknown): TeamMemoryPurgeWait => {
    const code = errorCode(error);
    if (code === 'object-store-unavailable') return 'object-store';
    if (code === 'share-not-usable' || code === 'share-remote-changed') return 'share';
    return code === 'git-remote-unavailable' ? 'git-remote' : 'retry';
  };

  const gitStep = (lane: Lane, id: string, tries: {failed: number}) =>
    Effect.gen(function* () {
      const branch = lane.branch;
      if (branch === undefined) return yield* stepFailed('share-not-usable');
      for (let attempt = 0; attempt < MAX_QUICK_LEASE_RETRIES; attempt += 1) {
        const pushed = yield* pushOnce(lane, branch, id, tries);
        if (pushed._tag === 'moved') continue;
        const record = yield* recordOf(id);
        const {onto: _onto, remains: _remains, rewriteFailure: _failure, ...rewritten} = record;
        // The remote has the tombstone, so from now on only the known versions are purged.
        yield* note({...withStep(pushed._tag === 'deleted' ? record : rewritten, 'pushed'), mode: 'versions'});
        return pushed;
      }
      return yield* stepFailed('git-remote-moved');
    });

  /**
   * The proposal branches after the push of the share branch (see `proposals.applyPurge`). It fetches, and looks again
   * after each change, so a branch that a person pushed meanwhile counts too. `rewritten` is false after the fallback
   * deletion, which keeps the text in the share history. Returns the number of refs that nobody could read. The record
   * names the branches that the server could not delete or move.
   */
  const purgeProposals = (lane: Lane, branch: string, id: string, rewritten: boolean) =>
    Effect.gen(function* () {
      const {bases = [], blobs = [], entries} = yield* recordOf(id);
      const purgedPaths = new Set(EffectArray.map(entries, entry => entry.pathHash));
      const purgedBlobs = new Set(blobs);
      const isPurged = (changes: readonly PurgeHistoryChange[]) =>
        Effect.gen(function* () {
          const files = new Map<string, string[]>();
          for (const {blob, path: file} of changes) {
            if (purgedPaths.has(sharePurgePathHash(file)) || (blob !== undefined && purgedBlobs.has(blob))) return true;
            if (blob !== undefined) files.set(blob, [...(files.get(blob) ?? []), file]);
          }
          const found = yield* git.mapBlobs(lane.worktree, [...files.keys()], (content, blob) =>
            EffectArray.some(files.get(blob) ?? [], file => {
              const {contentHash} = sharePurgedVersion(`${lane.root}/${file}`, content);
              return (
                registry.isPurged(lane.share, file, content) ||
                (contentHash !== undefined && registry.isPurgedContent(lane.share, contentHash))
              );
            }),
          );
          // Nobody can tell what a content that is too large to read holds.
          return EffectArray.some([...files.keys()], blob => found.get(blob) !== false);
        });
      const noteDeleted = (name: string, deleted: boolean) =>
        Effect.flatMap(recordOf(id), record => {
          const others = EffectArray.filter(record.deletedProposals ?? [], known => known !== name);
          return note({...record, deletedProposals: deleted ? [...others, name] : others});
        });
      for (let round = 0; ; round += 1) {
        let {unproved} = yield* git.fetch(lane, branch);
        const {again, moved, refused} = yield* onNetwork(
          lane,
          proposals.applyPurge(lane, branch, {bases, isPurged, note: noteDeleted, rewritten}),
        );
        if (again && round < MAX_QUICK_LEASE_RETRIES) continue;
        // A branch that moved in every round is not decided, so the purge must not end as a success.
        const undecided = [...refused, ...moved];
        const record = yield* recordOf(id);
        if (undecided.length > 0 || record.undeletedProposals !== undefined)
          yield* note({...record, undeletedProposals: undecided});
        if (again) ({unproved} = yield* git.fetch(lane, branch));
        return unproved;
      }
    });

  /**
   * Releases a share that a purge held: writes, the push lane and the refreshes go on, or the next unfinished purge of
   * the share takes it. A share that the purge held since the start of the writer gets its check for uncommitted files
   * here.
   */
  const release = (lane: Lane, id: string) =>
    Effect.gen(function* () {
      yield* lane.lock(
        Effect.gen(function* () {
          // The checked commit is of the old history. The next check reads the new history from its start.
          lane.purgeCheckedThrough = undefined;
          if (lane.unresolvedFiles === undefined) yield* reconciler.commitLeftoverFiles(lane);
          lane.purge = registry.hold(lane.share, id);
        }),
      );
      yield* Queue.offer(lane.wake, undefined);
      yield* writer.purgeAccess.refresh(lane.share);
    });

  /**
   * Takes the share over when its backlog is in Git and its store follows Git. A new purge fails after the drain
   * timeout; a resumed one waits, because it can have destroyed something already. A failed check or journal write is a
   * share that is not ready yet.
   */
  const drain = (lane: Lane, id: string, resumed: boolean) =>
    Effect.gen(function* () {
      const deadline = (yield* Clock.currentTimeMillis) + drainTimeout;
      let wait = RETRY_MILLISECONDS;
      for (;;) {
        const held = yield* attempt(
          lane.lock(
            Effect.gen(function* () {
              if (lane.pending.length > 0 || lane.storeSync !== undefined || lane.permanentFailure !== undefined)
                return false;
              // HEAD moves to the remote head next, so a local commit that the remote lacks must not exist.
              const ahead = yield* git.run(
                lane.worktree,
                ['rev-list', '--count', 'HEAD', '--not', '--remotes=origin'],
                'git-history-unreadable',
              );
              const unpushed = parseGitCount(ahead);
              if (unpushed !== 0) {
                // After a forced push to the share, the writer has commits that the remote lost and that no write
                // counts. They become the backlog, so the push lane brings the two histories together.
                const at = yield* Clock.currentTimeMillis;
                for (let index = 0; index < (unpushed ?? 0); index += 1) lane.pending.push({at});
                return false;
              }
              // Before HEAD can become a rewrite that the remote does not have: after this record, a restart never
              // takes HEAD for a backlog.
              yield* note(withStep(yield* recordOf(id), 'drained'));
              registry.arm(id);
              lane.purge = {id, phase: 'holding'};
              return true;
            }),
          ),
        );
        if (held.ok && held.value) {
          registry.wait(id, undefined);
          return true;
        }
        const left = deadline - (yield* Clock.currentTimeMillis);
        const code = held.ok ? undefined : errorCode(held.error);
        registry.wait(id, code === undefined ? 'share' : 'retry', code);
        if (code === undefined) drainFailures.delete(id);
        else {
          drainFailures.set(id, code);
          yield* Effect.logWarning(`Team memory purge ${id} waits and tries again: ${code}.`);
        }
        if (!resumed && (left <= 0 || lane.permanentFailure !== undefined)) return false;
        // An idle push lane answers a wake at once. After a failed check that answer would end every wait at once.
        if (code === undefined) yield* Queue.offer(lane.wake, undefined);
        yield* Effect.timeoutOption(Queue.take(lane.idle), resumed ? wait : Math.min(wait, left));
        // Only failed checks in a row make the wait longer.
        wait = code === undefined ? RETRY_MILLISECONDS : Math.min(wait * 2, MAX_RETRY_MILLISECONDS);
      }
    });

  const finish = (id: string, outcome: 'failed' | 'partial' | 'success') =>
    Effect.gen(function* () {
      const record = {...(yield* recordOf(id)), outcome};
      yield* untilDone(id, upload(record), () => 'object-store');
      yield* untilDone(id, note(record));
      // A returned version whose purge could not drain the share stays refused, and waits for the next hour.
      if (outcome === 'failed' && record.trigger === 'tombstone' && record.share !== undefined)
        for (const file of knownPaths.get(id) ?? []) {
          const pathHash = sharePurgePathHash(file);
          const tombstone = Option.getOrUndefined(
            EffectArray.findFirst(registry.tombstones(record.share), entry => entry.pathHash === pathHash),
          );
          if (tombstone !== undefined) yield* registry.noteReturned({path: file, share: record.share, tombstone});
        }
      yield* options.metrics.purge(outcome);
      yield* writeTeamMemoryPurgeLog({
        kind: record.kind,
        outcome,
        purgeId: id,
        reason: reasons.get(id) ?? (record.trigger === 'tombstone' ? 'tombstone' : 'not recorded'),
        share: record.share,
        steps: stepsOf(record),
        trigger: record.trigger,
        uriHash: record.uriHash,
      });
      // No check runs until the Git step of a purge ends, and that step can take in other purged versions from the remote.
      // The signal also starts the purge of a version that a refresh found while this purge was unfinished.
      const lane = record.share === undefined ? undefined : writer.purgeAccess.lane(record.share);
      if (lane !== undefined) yield* lane.lock(reconciler.checkPurged(lane));
      yield* Queue.offer(registry.signal, undefined);
    });

  /** The share part of a durable purge. Returns false when a new purge could not drain the share. */
  const runShare = (id: string, share: string, resumed: boolean) =>
    Effect.gen(function* () {
      const served = () => {
        const lane = writer.purgeAccess.lane(share);
        return lane?.branch !== undefined && lane.purge?.id === id;
      };
      yield* until(id, 'share', served);
      const lane = writer.purgeAccess.lane(share);
      if (lane === undefined) return yield* Effect.die(new Error('A served share has no lane.'));
      if (lane.purge?.phase !== 'holding' && !(yield* drain(lane, id, resumed))) {
        yield* lane.lock(
          Effect.sync(() => {
            lane.purge = registry.hold(share, id);
          }),
        );
        yield* Queue.offer(lane.wake, undefined);
        yield* writer.purgeAccess.refresh(share);
        return false;
      }
      yield* untilDone(id, deleteDurable(id, share, lane));
      yield* save(id);
      if (!(yield* recordOf(id)).done.includes('cleaned')) {
        const pushed = yield* untilDone(id, gitStep(lane, id, {failed: 0}), waitForRemote, lane.idle);
        yield* save(id);
        yield* untilDone(
          id,
          Effect.filterOrFail(
            reconciler.storeFollowsGit(lane),
            followed => followed,
            () => stepFailed('store-refresh-failed'),
          ),
        );
        if (pushed._tag === 'pushed') {
          const branch = lane.branch ?? '';
          const {blobs = [], entries} = yield* recordOf(id);
          const paths = new Set(EffectArray.map(entries, entry => entry.pathHash));
          const cleaned = yield* untilDone(
            id,
            Effect.gen(function* () {
              // The answer of the purge comes from what the remote holds now, not from what the steps before did. Each
              // try fetches, because the cleanup removes the refs that the answer comes from.
              const unproved = yield* purgeProposals(lane, branch, id, true);
              // No fetch or push runs, and no commit can lose an object that it just wrote.
              const held = yield* onNetwork(
                lane,
                lane.lock(git.removeOldObjects(lane, branch, file => paths.has(sharePurgePathHash(file)), blobs)),
              );
              return {...held, unproved};
            }),
            waitForRemote,
            lane.idle,
          );
          if (cleaned.returned)
            yield* Effect.logWarning(
              `Team memory purge ${id}: a clone pushed the old history of share ${share} back during the purge.`,
            );
          else if (cleaned.copies > 0)
            yield* Effect.logWarning(
              `Team memory purge ${id}: ${cleaned.copies} purged file versions stay in Git, because another file of share ${share} has the same content. Purge that memory too.`,
            );
          const {refsUnread = false, undeletedProposals = []} = yield* recordOf(id);
          const uncertain = cleaned.unproved + undeletedProposals.length;
          if (refsUnread)
            yield* Effect.logError(
              `Team memory purge ${id}: other refs of the remote of share ${share} could not be read before the push, so one of them can still hold a version that the purge does not know.`,
            );
          if (cleaned.otherRefs || uncertain > 0)
            yield* Effect.logError(
              `Team memory purge ${id}: ${cleaned.otherRefs ? 'other refs' : 'no checked ref'} of the remote of share ${share} still hold the purged memory, and ${uncertain} could not be checked or deleted.`,
            );
          const remains =
            cleaned.otherRefs || uncertain > 0 || refsUnread
              ? 'other-refs'
              : cleaned.returned
                ? 'returned'
                : cleaned.copies > 0
                  ? 'copies'
                  : undefined;
          if (remains !== undefined)
            yield* untilDone(
              id,
              Effect.flatMap(recordOf(id), record => note({...record, remains})),
            );
        } else {
          yield* untilDone(id, purgeProposals(lane, lane.branch ?? '', id, false), waitForRemote, lane.idle);
          yield* untilDone(id, git.deleteRefs(lane.worktree));
        }
        yield* untilDone(
          id,
          Effect.flatMap(recordOf(id), record => note(withStep(record, 'cleaned'))),
        );
      }
      yield* untilDone(id, release(lane, id));
      return true;
    });

  const compact = (id: string, rewritten: Set<string>) =>
    Effect.gen(function* () {
      const record = yield* recordOf(id);
      const root = record.share === undefined ? undefined : `${cursorCloudMemoryRoot(runtime.user, record.share)}/`;
      const named = (uri: string) =>
        root === undefined
          ? entryOf(record, sharePurgePathHash(uri)) !== undefined
          : EffectString.startsWith(root)(uri) &&
            entryOf(record, sharePurgePathHash(EffectString.slice(root.length)(uri))) !== undefined;
      // A new memory at the purged path is in the store, and its index rows stay.
      const stored = new Set(
        yield* listStored(
          root === undefined ? teamMemoryHandoffsRoot(runtime.user) : `${root}${OWNED_MEMORY_DIRECTORY}`,
        ),
      );
      const refresh = (uris: readonly string[]) =>
        Effect.gen(function* () {
          yield* writer.purgeAccess.indexUpdate(uris);
          // A write keeps only the index of active memories current.
          yield* expireRecallIndexValidation(runtime.agentContextHome, true, uris);
          yield* loadRecallIndexData(runtime, {
            allowedUriScopes: [],
            includeInactive: true,
            memoryIds: [],
            validateNow: true,
          });
        }).pipe(Effect.provideContext(services));
      // The index rows of a memory that exists again can still have the purged text.
      const again = EffectArray.filter([...stored], named);
      if (again.length > 0) yield* refresh(again);
      yield* compactTeamMemoryIndexes(
        runtime.agentContextHome,
        uri => named(uri) && !stored.has(uri),
        refresh,
        rewritten,
        named,
      );
    }).pipe(Effect.provideContext(services));

  /**
   * The object store step. It waits until volume recovery needs the old snapshot and feed records no more, and until
   * every configured share is served: the new snapshot replaces all older ones, so it must hold each share.
   */
  const objectsStep = (id: string) =>
    Effect.gen(function* () {
      yield* until(id, 'pending-restores', () => recovery.pendingCount() === 0);
      yield* until(id, 'share', () => {
        const configured = options.configured();
        return configured !== undefined && EffectArray.every([...configured], share => writer.hasShare(share));
      });
      const sequence = (yield* recordOf(id)).sequence ?? 0;
      yield* Effect.sleep(readerGrace);
      yield* untilDone(id, snapshots.publishAndForget(sequence, compact(id, new Set())), () => 'object-store');
      yield* untilDone(
        id,
        Effect.flatMap(recordOf(id), record => note(withStep(record, 'objects'))),
      );
    });

  const runPurge = (id: string, resumed: boolean) =>
    Effect.gen(function* () {
      const record = yield* recordOf(id);
      if (record.outcome !== undefined) return;
      if (record.kind === 'durable' && record.share !== undefined) {
        if (!record.done.includes('cleaned') && !(yield* runShare(id, record.share, resumed)))
          return yield* finish(id, 'failed');
      } else {
        yield* untilDone(id, deleteHandoff(id));
        yield* save(id);
      }
      // The store, the feed and the snapshots never held a version that came back through Git, and a retry of a
      // pending rewrite follows a purge that cleaned them.
      if (record.trigger === 'operator') yield* objectsStep(id);
      yield* finish(id, (yield* recordOf(id)).remains === undefined ? 'success' : 'partial');
    });

  const launch = (id: string, resumed: boolean) =>
    Effect.gen(function* () {
      running.set(id, yield* Queue.sliding<void>(1));
      yield* Effect.forkIn(
        // Each step tries again by itself. Whatever else fails, the purge goes on from its record: a share that refuses
        // writes always has a purge that runs.
        untilDone(id, runPurge(id, resumed)).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              running.delete(id);
            }),
          ),
        ),
        scope,
      );
    });

  /**
   * Records the intent in the object store and the journal, then starts the purge. While it is recorded, the share
   * already refuses writes; a failed record clears that, and the journal says that the purge failed.
   */
  const begin = (record: TeamMemoryPurgeRecord, lane: Lane | undefined) =>
    Effect.gen(function* () {
      if (lane !== undefined)
        yield* lane.lock(
          Effect.sync(() => {
            lane.purge = {id: record.id, phase: 'draining'};
          }),
        );
      const recorded = yield* Effect.exit(Effect.andThen(upload(record), note(record)));
      if (recorded._tag === 'Failure') {
        const failedRecord: TeamMemoryPurgeRecord = {...record, outcome: 'failed'};
        const cleared = yield* Effect.exit(upload(failedRecord));
        yield* Effect.ignore(note(failedRecord));
        registry.set(failedRecord);
        if (lane !== undefined) {
          yield* lane.lock(
            Effect.sync(() => {
              lane.purge = undefined;
            }),
          );
          yield* Queue.offer(lane.wake, undefined);
        }
        return yield* refuse(
          'store-unavailable',
          cleared._tag === 'Success'
            ? 'The purge intent could not be recorded in the object store and the journal. Nothing was changed.'
            : 'The purge intent could not be recorded in the object store and the journal. Nothing was changed, but the object store can hold the intent: then the next start of the writer runs this purge.',
        );
      }
      if (record.kind === 'handoff') registry.arm(record.id);
      yield* launch(record.id, false);
    }).pipe(Effect.uninterruptible);

  /**
   * Every version of the named memories that a store still holds, by URI: the live store, the worktree and the Git
   * history, the conflict records, the change feed and the snapshots. For a handoff, also each copy that the cleanup
   * job archived from it. A store that cannot be read fails, so a purge never misses a version in silence. `blobs` are
   * the Git blobs of each memory. `unread` is true when the refs of the clone other than the share branch could not be
   * read.
   */
  const findVersions = (targets: readonly TeamMemoryPurgeCandidate[]) =>
    Effect.gen(function* () {
      const found = new Map<string, readonly SharePurgedVersion[]>();
      const blobs = new Map<string, readonly string[]>();
      let unread = false;
      const uris = new Set(EffectArray.map(targets, target => target.uri));
      const add = (uri: string, content: string | Uint8Array | null | undefined) => {
        if (content === undefined || content === null) return;
        if (!uris.has(uri)) {
          if (!isTeamMemoryHandoffUri(runtime.user, uri) || typeof content !== 'string') return;
          const archivedFrom = parseMemoryDocument(uri, content)?.metadata.archivedFrom;
          if (archivedFrom === undefined || !uris.has(archivedFrom)) return;
        }
        found.set(uri, mergeSharePurgedVersions(found.get(uri) ?? [], [sharePurgedVersion(uri, content)]));
      };
      for (const target of targets) {
        add(target.uri, yield* readStored(target.uri));
        const lane = target.share === undefined ? undefined : writer.purgeAccess.lane(target.share);
        const file = target.path;
        if (lane === undefined || file === undefined) continue;
        add(target.uri, yield* lane.lock(readWorktreeMemoryFile(lane.worktree, file)));
        const {refsUnread, value: history} = yield* git.withOwnAlone(['HEAD', '--remotes'], revisions =>
          git.versionsOf(lane.worktree, revisions, {path: file, uri: target.uri}),
        );
        unread ||= refsUnread;
        blobs.set(target.uri, [...history.blobs.keys()]);
        if (history.blobs.size > 0)
          found.set(
            target.uri,
            mergeSharePurgedVersions(
              found.get(target.uri) ?? [],
              EffectArray.filter([...history.blobs.values()], Predicate.isNotUndefined),
            ),
          );
        for (const conflict of yield* conflicts.recordsFor(lane.share, record => record.relativePath === file)) {
          add(target.uri, conflict.localContent);
          add(target.uri, conflict.sharedContent);
        }
      }
      if (EffectArray.some(targets, target => target.share === undefined))
        for (const uri of yield* listStored(teamMemoryHandoffsRoot(runtime.user))) add(uri, yield* readStored(uri));
      for (const key of yield* objectStore.list(CHANGE_FEED_PREFIX)) {
        if (changeFeedKeySequence(key) === undefined) continue;
        const bytes = yield* objectStore.get(key);
        // Retention can delete a record while this runs.
        if (bytes === undefined) continue;
        for (const change of decodeChangeFeedRecord(bytes)?.changes ?? []) add(change.uri, change.body);
      }
      for (const key of yield* listSnapshotKeys(objectStore)) {
        const manifest = yield* readSnapshotManifest(objectStore, key);
        if (manifest === undefined) continue;
        const parts = yield* readSnapshotParts(objectStore, manifest, isSnapshotArchivePart).pipe(
          // A damaged snapshot cannot be read by anyone, and the cleanup deletes it.
          Effect.catchIf(Predicate.isString, () => Effect.succeed([])),
        );
        for (const part of parts)
          for (const entry of decodeSnapshotArchive(part.bytes) ?? []) {
            add(entry.uri, entry.content);
            add(entry.uri, entry.base);
          }
      }
      return {blobs, found, unread};
    }).pipe(
      Effect.mapError(error => {
        const code = errorCode(error);
        return refuse('store-unavailable', `A store could not be read (${code}). Nothing was changed.`);
      }),
      Effect.provideContext(services),
    );

  /** The memories that an operator names: a URI in any form that `read_context` accepts, or a share path. */
  const resolveTarget = (input: string) =>
    Effect.gen(function* () {
      const shares = writer.purgeAccess.lanes();
      const inShare = (share: string, file: string): TeamMemoryPurgeCandidate => ({
        path: file,
        share,
        uri: `${cursorCloudMemoryRoot(runtime.user, share)}/${file}`,
      });
      if (OWNED_MEMORY_PATH.test(input)) return EffectArray.map(shares, lane => inShare(lane.share, input));
      const [share = '', ...rest] = EffectString.split('/')(input);
      const file = EffectArray.join(rest, '/');
      if (EffectArray.some(shares, lane => lane.share === share) && OWNED_MEMORY_PATH.test(file))
        return [inShare(share, file)];
      const parsed = Option.liftThrowable(
        () => resourceIdWithoutAnchor(parseResourceId(expandPersonalMemoryReference(input, runtime.user))).canonicalUri,
      )();
      if (Option.isNone(parsed)) return [];
      const memoryId = memoryIdFromIdentityAlias(parsed.value);
      const uri =
        memoryId === undefined
          ? parsed.value
          : (yield* loadRecallMemoryIdentities(runtime, {
              allowedUriScopes: [canonicalResourceUri('user', [uriSegment(runtime.user), 'memories'])],
              memoryIds: [memoryId],
              validateNow: true,
            }).pipe(
              // A write can move the index during the lookup.
              Effect.retry({times: 2}),
              // A failed lookup is not an unknown memory: the operator must not think that nothing is left.
              Effect.mapError(() =>
                refuse('store-unavailable', 'The memory ID could not be looked up. Try again. Nothing was changed.'),
              ),
            ))[0]?.uri;
      if (uri === undefined) return [];
      if (isTeamMemoryHandoffUri(runtime.user, uri)) return [{uri}];
      return EffectArray.flatMap(shares, lane => {
        const relative = EffectString.startsWith(`${lane.root}/`)(uri)
          ? EffectString.slice(lane.root.length + 1)(uri)
          : '';
        return OWNED_MEMORY_PATH.test(relative) ? [inShare(lane.share, relative)] : [];
      });
    }).pipe(Effect.provideContext(services));

  /** The lane of a share that a new purge can use. */
  const usableLane = (share: string) =>
    Effect.gen(function* () {
      const lane = writer.purgeAccess.lane(share);
      if (registry.unfinished(share) !== undefined)
        return yield* refuse('purge-running', `Another purge of share ${share} is not finished. Nothing was changed.`);
      if (lane?.branch === undefined || lane.permanentFailure !== undefined)
        return yield* refuse(
          'share-not-ready',
          `Share ${share} is not served or is stuck. Restore it first; see /healthz/shares. Nothing was changed.`,
        );
      if (yield* options.remoteChanged(lane))
        return yield* refuse(
          'share-not-ready',
          `The config names another remote for share ${share} than the origin address of the server clone, so this purge would not reach the repository of the config. ${REMOTE_CHANGED_HINT} Nothing was changed.`,
        );
      return lane;
    });

  const newRecord = (record: Omit<TeamMemoryPurgeRecord, 'done' | 'id' | 'startedAt'>) =>
    Effect.map(Clock.currentTimeMillis, (startedAt): TeamMemoryPurgeRecord => ({
      ...record,
      done: [],
      id: `tp-${randomHex(12)}`,
      startedAt,
    }));

  /** The operator retry of a partial purge, by its ID: only the Git step runs again. */
  const startRetry = (previous: string) =>
    Effect.gen(function* () {
      const record = registry.get(previous);
      if (record === undefined) return yield* refuse('not-found', 'No purge has this ID. Nothing was changed.');
      if (record.outcome !== 'partial' || record.share === undefined)
        return yield* refuse('invalid-target', 'Only a partial purge can be retried. Nothing was changed.');
      if (record.remains === 'copies')
        return yield* refuse(
          'invalid-target',
          'Another memory of the share has the same content. Purge that memory by its path. Nothing was changed.',
        );
      const lane = yield* usableLane(record.share);
      const retry = yield* newRecord({
        ...(record.blobs === undefined ? {} : {blobs: record.blobs}),
        ...(record.tooLarge === undefined ? {} : {tooLarge: record.tooLarge}),
        entries: record.entries,
        kind: 'durable',
        mode: 'versions',
        share: record.share,
        trigger: 'retry',
        uriHash: record.uriHash,
      });
      return {lane, retry};
    });

  /**
   * `serve admin purge`: checks the request, finds every version, records the intent and starts the purge in the
   * background. A refusal changed nothing. `otherPaths` are paths of the share that held the same memory before or
   * after a move: the purge does not touch them, and only the answer to the operator names them.
   */
  const start = (request: {
    readonly target: string;
    readonly reason: string;
  }): Effect.Effect<TeamMemoryPurgeStarted, TeamMemoryPurgeRefused> =>
    Semaphore.withPermits(
      starting,
      1,
    )(
      Effect.gen(function* () {
        const target = EffectString.trim(request.target);
        const reason = EffectString.trim(request.reason);
        if (!REASON.test(reason))
          return yield* refuse('invalid-reason', 'A purge needs a reason of 1 to 200 characters in one line.');
        const waiting = recovery.pendingCount();
        if (waiting > 0)
          return yield* refuse(
            'pending-restores',
            `Volume recovery still restores ${waiting} memories (pendingRestores in /healthz/shares). Start the purge when it is zero. Nothing was changed.`,
          );
        if (TEAM_MEMORY_PURGE_ID.test(target)) {
          const {lane, retry} = yield* startRetry(target);
          reasons.set(retry.id, reason);
          yield* begin(retry, lane);
          return {id: retry.id};
        }
        const candidates = yield* resolveTarget(target);
        if (candidates.length === 0)
          return yield* refuse(
            'not-found',
            'The target names no memory of a served share and no handoff, so no store was searched. An ID works only for a live memory; name a deleted memory by its URI or share path. Nothing was changed.',
          );
        const {blobs, found, unread} = yield* findVersions(candidates);
        const held = EffectArray.filter(candidates, candidate => found.has(candidate.uri));
        const memory = held[0] ?? (found.size > 0 ? candidates[0] : undefined);
        if (memory === undefined && unread)
          return yield* refuse(
            'store-unavailable',
            'The share branch holds no version of this memory, and the other refs of the share could not be read. Try again. Nothing was changed.',
          );
        if (memory === undefined)
          return yield* refuse('not-found', 'No store holds any version of this memory. Nothing was changed.');
        if (held.length > 1)
          return yield* refuse(
            'ambiguous-path',
            'More than one share holds this path. Name it as <share>/<path>. Nothing was changed.',
          );
        const uriHash = teamMemoryPurgeUriHash(memory.uri);
        if (memory.share === undefined || memory.path === undefined) {
          if (EffectArray.some(registry.all(), record => record.outcome === undefined && record.uriHash === uriHash))
            return yield* refuse('purge-running', 'Another purge of this handoff is not finished.');
          const uris = EffectArray.dedupe([memory.uri, ...found.keys()]);
          const record = yield* newRecord({
            entries: EffectArray.map(uris, uri => ({
              pathHash: sharePurgePathHash(uri),
              versions: found.get(uri) ?? [],
            })),
            kind: 'handoff',
            mode: 'path',
            trigger: 'operator',
            uriHash,
          });
          reasons.set(record.id, reason);
          knownPaths.set(record.id, uris);
          yield* begin(record, undefined);
          return {id: record.id};
        }
        const lane = yield* usableLane(memory.share);
        const record = yield* newRecord({
          entries: [{pathHash: sharePurgePathHash(memory.path), versions: found.get(memory.uri) ?? []}],
          kind: 'durable',
          mode: 'path',
          share: memory.share,
          trigger: 'operator',
          uriHash,
        });
        const purgedPath = memory.path;
        const {refsUnread, value: otherPaths} = yield* git
          .withOwnAlone(['HEAD', '--remotes'], revisions =>
            git.otherPathsOf(lane.worktree, revisions, purgedPath, blobs.get(memory.uri) ?? [], OWNED_MEMORY_DIRECTORY),
          )
          .pipe(
            Effect.mapError(error =>
              refuse('store-unavailable', `The Git history could not be read (${error.message}). Nothing was changed.`),
            ),
          );
        reasons.set(record.id, reason);
        knownPaths.set(record.id, [memory.path]);
        yield* begin(record, lane);
        return {
          id: record.id,
          ...(otherPaths.length === 0 ? {} : {otherPaths}),
          ...(unread || refsUnread ? {otherRefsUnread: true} : {}),
        };
      }),
    );

  /**
   * Purges each version that Git brought back, at most once in an hour for each path. A path that came back sooner
   * stays listed: the writer never serves it, and purges it after the hour. Returns the time until the first listed
   * path can be due, or `undefined` without one.
   */
  const repurge = Semaphore.withPermits(
    starting,
    1,
  )(
    Effect.gen(function* () {
      const waits: number[] = [];
      for (const entry of registry.returned()) {
        const lane = writer.purgeAccess.lane(entry.share);
        if (
          lane?.branch === undefined ||
          lane.permanentFailure !== undefined ||
          recovery.pendingCount() > 0 ||
          registry.unfinished(entry.share) !== undefined ||
          (yield* options.remoteChanged(lane))
        ) {
          waits.push(MAX_RETRY_MILLISECONDS);
          continue;
        }
        const {pathHash} = entry.tombstone;
        const last = EffectArray.reduce(registry.all(), Number.NEGATIVE_INFINITY, (latest, record) =>
          record.trigger === 'tombstone' && record.share === entry.share && entryOf(record, pathHash) !== undefined
            ? Math.max(latest, record.startedAt)
            : latest,
        );
        // The clock is read after the Git command above, so the time of that command does not make the wait longer.
        const left = last + REPURGE_INTERVAL_MILLISECONDS - (yield* Clock.currentTimeMillis);
        if (left > 0) {
          waits.push(left);
          continue;
        }
        const versions = EffectArray.findFirst(registry.tombstones(entry.share), known => known.pathHash === pathHash);
        // A version that is too large to read has no digest, so only the earlier purges of the path know its blob.
        const earlier = EffectArray.filter(
          registry.all(),
          record => record.share === entry.share && entryOf(record, pathHash) !== undefined,
        );
        const blobs = EffectArray.dedupe(EffectArray.flatMap(earlier, record => record.blobs ?? []));
        const record = yield* newRecord({
          ...(blobs.length === 0 ? {} : {blobs}),
          ...(EffectArray.some(earlier, ({tooLarge}) => tooLarge === true) ? {tooLarge: true} : {}),
          entries: [{pathHash, versions: Option.getOrElse(versions, () => entry.tombstone).versions}],
          kind: 'durable',
          mode: 'versions',
          share: entry.share,
          trigger: 'tombstone',
          uriHash: teamMemoryPurgeUriHash(`${lane.root}/${entry.path}`),
        });
        knownPaths.set(record.id, [entry.path]);
        yield* begin(record, lane);
        registry.clearReturned(entry.share, entry.path);
      }
      return waits.length === 0 ? undefined : Math.min(...waits);
    }),
  );
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      let wait: number | undefined;
      for (;;) {
        yield* wait === undefined
          ? Queue.take(registry.signal)
          : Effect.timeoutOption(Queue.take(registry.signal), wait);
        wait = yield* repurge.pipe(
          Effect.catch(error =>
            Effect.as(
              Effect.logError('Team memory: a returned purged memory was not purged again.', {error: errorCode(error)}),
              MAX_RETRY_MILLISECONDS,
            ),
          ),
        );
      }
    }),
  );

  const status = (id: string): TeamMemoryPurgeStatus | undefined => {
    const record = registry.get(id);
    if (record === undefined) return undefined;
    const wait = registry.waitingFor(id);
    const undeleted = record.undeletedProposals ?? [];
    const lastFailure =
      record.outcome === undefined
        ? wait?.lastFailure
        : record.outcome === 'failed'
          ? drainFailures.get(id)
          : record.rewriteFailure;
    const hint =
      record.outcome === undefined && lastFailure === 'share-remote-changed'
        ? `The purge waits before its push, and the share refuses durable writes, because the config names another remote than the origin address of the server clone. ${REMOTE_CHANGED_HINT} The purge then goes on by itself.`
        : record.tooLarge === true && (record.remains === 'pending-rewrite' || record.remains === 'returned')
          ? `The Git history of the share branch still holds ${PURGE_TOO_LARGE_REASON}. ${record.remains === 'returned' ? 'Stop the use of any old clone of the share' : record.rewriteFailure === undefined ? 'Allow the server to force-push the share branch' : 'Correct what lastFailure names'}, then start a new purge by path: threadnote serve admin purge ${record.share ?? '<share>'}/<path> --reason <text>`
          : record.remains === 'pending-rewrite' && record.rewriteFailure !== undefined
            ? `The server could not read or rewrite the history of the share branch itself, so it deleted the memory with a normal commit and the history still holds it. Correct what lastFailure names, then run: threadnote serve admin purge ${id} --reason <text>`
            : record.remains === 'returned'
              ? `A clone pushed the old history of the share back during the purge. The server purges the memory again when it finds it. To do that yourself, stop the use of that clone, then run: threadnote serve admin purge ${id} --reason <text>`
              : record.remains === 'pending-rewrite'
                ? `The remote rejected the forced push, so its Git history still holds the memory. Allow the server to force-push the share branch, then run: threadnote serve admin purge ${id} --reason <text>`
                : record.remains === 'other-refs'
                  ? `Other refs of the share remote, such as branches, tags or pull requests, are the cause: they still hold the memory, have a version at its path that the share branch does not have, or cannot be read. Delete them, or ask the support of the Git host to remove them, then run: threadnote serve admin purge ${id} --reason <text>`
                  : record.remains === 'copies'
                    ? 'Another memory of the share has the same content, so the text stays in Git and in the object store. Purge that memory too.'
                    : record.outcome === 'failed'
                      ? 'The purge changed nothing: the share did not push its backlog in time, or the intent was not recorded. Check /healthz/shares, then start it again.'
                      : undefined;
    return {
      id,
      kind: record.kind,
      startedAt: record.startedAt,
      state: record.outcome ?? (wait === undefined ? 'running' : 'waiting'),
      steps: stepsOf(record),
      trigger: record.trigger,
      uriHash: record.uriHash,
      ...(record.share === undefined ? {} : {share: record.share}),
      ...(record.outcome !== undefined || wait === undefined ? {} : {waitingFor: wait.reason}),
      ...(lastFailure === undefined ? {} : {lastFailure}),
      ...(hint === undefined
        ? {}
        : {
            hint: EffectArray.join(
              [
                ...(undeleted.length === 0
                  ? []
                  : ['The server could not delete or move the branches in undeletedProposals. Delete them first.']),
                ...(record.refsUnread === true
                  ? [
                      'The server could not read every other ref, so it does not know each version of the memory. Compare each remaining branch, tag and pull request with the text of the memory yourself, because a retry does not recognise such a copy.',
                    ]
                  : []),
                hint,
              ],
              ' ',
            ),
          }),
      ...(record.deletedProposals === undefined || record.deletedProposals.length === 0
        ? {}
        : {deletedProposals: record.deletedProposals}),
      ...(undeleted.length === 0 ? {} : {undeletedProposals: undeleted}),
      ...(record.outcome === undefined || record.outcome === 'failed'
        ? {}
        : {
            limits:
              record.kind === 'durable'
                ? [TEAM_MEMORY_PURGE_LIMITS.bucket, TEAM_MEMORY_PURGE_LIMITS.git]
                : [TEAM_MEMORY_PURGE_LIMITS.bucket],
          }),
    };
  };

  /**
   * At the start of the writer, before any share or route is served: the intent of each unfinished purge is in the
   * journal again, its memory leaves the store, and the journal gets the delete. Then its other steps run in the
   * background when they can. A local deletion that fails here is tried again there.
   */
  const resume = Effect.gen(function* () {
    for (const record of registry.all()) {
      if (record.outcome !== undefined) continue;
      yield* Effect.logWarning(`Team memory purge ${record.id} is not finished; the writer resumes it.`);
      const {share} = record;
      if (!record.done.includes('deleted'))
        yield* (share === undefined ? deleteHandoff(record.id) : deleteDurable(record.id, share, undefined)).pipe(
          Effect.catchCause(cause =>
            Cause.hasInterrupts(cause)
              ? Effect.interrupt
              : Effect.logError(`Team memory purge ${record.id}: the local deletion failed; it is tried again.`, {
                  error: errorCode(Cause.squash(cause)),
                }),
          ),
        );
      yield* launch(record.id, true);
    }
  });

  return {
    resume,
    start,
    status,
    /** Ends the waits of every running purge, after a share is served or a restore finished. */
    wake: Effect.suspend(() =>
      Effect.forEach([...running.values()], queue => Queue.offer(queue, undefined), {discard: true}),
    ),
  };
});

/** The state of each step for the status and the log line. */
function stepsOf(record: TeamMemoryPurgeRecord): TeamMemoryPurgeStatus['steps'] {
  const done = new Set(record.done);
  const state = (step: TeamMemoryPurgeRecord['done'][number], needed = true): TeamMemoryPurgeStepState =>
    !needed ? 'not-needed' : done.has(step) ? 'done' : 'pending';
  const durable = record.kind === 'durable';
  const rejected = record.remains === 'pending-rewrite';
  return {
    clean: rejected ? 'not-needed' : state('cleaned', durable),
    delete: state('deleted'),
    drain: state('drained', durable),
    objects: state('objects', record.trigger === 'operator'),
    push: rejected ? (record.rewriteFailure === undefined ? 'rejected' : 'failed') : state('pushed', durable),
  };
}
