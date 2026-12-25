import {Array as EffectArray, Effect, Option, Order, Queue} from 'effect';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {
  isSharePurgedText,
  matchSharePurgeTombstone,
  mergeSharePurgeTombstones,
  sharePurgePathHash,
  type SharePurgeTombstone,
} from '../share/purge_tombstone.js';
import type {TeamMemoryPurgeRecord} from './write_journal.js';

/** The hash of a memory URI that a purge record, a log line and the purge status carry instead of the URI. */
export const teamMemoryPurgeUriHash = (uri: string) => sha256HexSync(`threadnote-purge-uri-v1\0${uri}`);

/** What no purge can remove, for the prompt and the status. */
export const TEAM_MEMORY_PURGE_LIMITS = {
  bucket: 'A bucket with object versioning keeps the old object versions; delete them in the bucket.',
  git: 'The Git host can keep the old commits in its caches and in pull requests; ask its support to remove them. Clones on laptops keep them too.',
} as const;

/** What an unfinished purge waits for, as a bounded code. */
export type TeamMemoryPurgeWait = 'git-remote' | 'object-store' | 'pending-restores' | 'retry' | 'share';

/** The purge part of a share status. */
export interface TeamMemorySharePurgeStatus {
  readonly purge?: {
    readonly id: string;
    readonly state: 'in-progress' | 'waiting';
    readonly waitingFor?: TeamMemoryPurgeWait;
    readonly lastFailure?: string;
  };
  /** The purged paths whose old versions are still in the Git history of the remote. */
  readonly pendingRewrites?: number;
}

/** A purged version that Git brought back, and that the writer does not serve. */
export interface TeamMemoryReturnedPurge {
  readonly share: string;
  readonly path: string;
  readonly tombstone: SharePurgeTombstone;
}

/** The tombstones that a purge record stands for. */
const tombstonesOf = (record: TeamMemoryPurgeRecord) =>
  EffectArray.map(record.entries, (entry): SharePurgeTombstone => ({
    pathHash: entry.pathHash,
    purgedAt: record.startedAt,
    versions: entry.versions,
  }));

/**
 * What the writer knows about purges, in memory: the purge records of the journal and the object store. Every way into
 * the store, the change feed, a snapshot, a conflict record and a restore asks it, so a purged version never comes
 * back, also while a purge is not finished. It does no I/O.
 *
 * It never takes the tombstone file of a share for a record: anyone who pushes to the share can write that file, and a
 * record lets the writer refuse content and force-push a rewritten history.
 */
export const makeTeamMemoryPurgeRegistry = Effect.gen(function* () {
  const records = new Map<string, TeamMemoryPurgeRecord>();
  const waits = new Map<string, {readonly reason: TeamMemoryPurgeWait; readonly lastFailure?: string}>();
  /**
   * The purges that can no longer fail without an effect. A new purge that still drains the share keeps nothing out:
   * when it times out, it changed nothing.
   */
  const armed = new Set<string>();
  /** The tombstones of the purge records, by share; dropped when a record changes. */
  const merged = new Map<string, readonly SharePurgeTombstone[]>();
  const returned = new Map<string, TeamMemoryReturnedPurge>();
  /** Signals that a returned version may be purged again. */
  const signal = yield* Queue.sliding<void>(1);

  const set = (record: TeamMemoryPurgeRecord) => {
    records.set(record.id, record);
    if (record.share !== undefined) merged.delete(record.share);
  };

  const arm = (id: string) => {
    armed.add(id);
    merged.clear();
  };

  /** A failed purge removed nothing, so it guards nothing. */
  const guarding = () =>
    EffectArray.filter([...records.values()], record => record.outcome !== 'failed' && armed.has(record.id));

  /**
   * The purged paths whose old versions are still in the remote history, with the purge that deleted each one and the
   * head that its deletion was committed on. A later purge of the share whose forced push succeeded rewrote them too,
   * except a path with a version that is too large to read: only a purge of that path, or a retry with success, did.
   * A purge whose push worked, but that left such a version because a clone had pushed it back, waits for the same; it
   * has no `onto`.
   */
  const pendingRewrites = (share: string) => {
    const pending = new Map<string, {readonly onto?: string; readonly record: TeamMemoryPurgeRecord}>();
    for (const record of EffectArray.sort(
      EffectArray.filter([...records.values()], candidate => candidate.share === share),
      Order.mapInput(Order.Number, (candidate: TeamMemoryPurgeRecord) => candidate.startedAt),
    )) {
      if (record.remains === 'pending-rewrite' && record.onto !== undefined) {
        for (const entry of record.entries) pending.set(entry.pathHash, {onto: record.onto, record});
        continue;
      }
      if (record.done.includes('pushed')) {
        const complete = new Set(
          record.trigger === 'operator' || record.outcome === 'success'
            ? EffectArray.map(record.entries, entry => entry.pathHash)
            : [],
        );
        for (const [pathHash, waiting] of pending)
          if (waiting.record.tooLarge !== true || complete.has(pathHash)) pending.delete(pathHash);
      }
      if (record.remains === 'returned' && record.tooLarge === true)
        for (const entry of record.entries) pending.set(entry.pathHash, {record});
    }
    return pending;
  };

  const tombstones = (share: string): readonly SharePurgeTombstone[] => {
    const known = merged.get(share);
    if (known !== undefined) return known;
    const pending = pendingRewrites(share);
    const all = EffectArray.map(
      mergeSharePurgeTombstones(
        [],
        EffectArray.flatMap(guarding(), record =>
          record.kind === 'durable' && record.share === share ? tombstonesOf(record) : [],
        ),
      ),
      (entry): SharePurgeTombstone => {
        const onto = pending.get(entry.pathHash)?.onto;
        return onto === undefined ? entry : {...entry, pendingRewrite: {onto}};
      },
    );
    merged.set(share, all);
    return all;
  };

  /** The unfinished purge of a share, whatever step it is in. */
  const unfinished = (share: string) =>
    Option.getOrUndefined(
      EffectArray.findFirst([...records.values()], record => record.share === share && record.outcome === undefined),
    );

  /** The purge of a share, other than `except`, whose Git step is not finished. */
  const openGit = (share: string, except?: string) =>
    Option.getOrUndefined(
      EffectArray.findFirst(
        [...records.values()],
        record =>
          record.id !== except &&
          record.kind === 'durable' &&
          record.share === share &&
          record.outcome === undefined &&
          !record.done.includes('cleaned'),
      ),
    );

  const names = (record: TeamMemoryPurgeRecord, pathHash: string) =>
    EffectArray.some(record.entries, entry => entry.pathHash === pathHash);

  /** True for content of a share path that the writer must not serve, store or upload. */
  const isPurged = (share: string, relativePath: string, content: string | Uint8Array) => {
    const open = openGit(share);
    // Until the remote has the rewritten history, the mode is `path` and nothing at the path can be a new memory.
    if (
      open !== undefined &&
      armed.has(open.id) &&
      open.mode === 'path' &&
      names(open, sharePurgePathHash(relativePath))
    )
      return true;
    return matchSharePurgeTombstone(tombstones(share), relativePath, content) !== undefined;
  };

  /**
   * Like `isPurged`, for volume recovery of a handoff, which has no tombstone file. Its path is its URI. `sequence` is
   * the change-feed position that the content comes from, and `at` the latest time that it can be from: content from
   * after the purge is a new handoff. A purge that ended left no old object to restore from.
   */
  const isPurgedHandoff = (uri: string, content: string, sequence: number, at: number) =>
    EffectArray.some(guarding(), record => {
      if (record.kind !== 'handoff' || record.outcome !== undefined) return false;
      if (record.sequence !== undefined && sequence > record.sequence) return false;
      if (record.mode === 'path' && at <= record.startedAt && names(record, sharePurgePathHash(uri))) return true;
      return matchSharePurgeTombstone(tombstonesOf(record), uri, content) !== undefined;
    });

  return {
    /** Every record, oldest first. */
    all: (): readonly TeamMemoryPurgeRecord[] => [...records.values()],
    arm,
    get: (id: string) => records.get(id),
    set,
    unfinished,
    openGit,
    /** How the open purge of a share, other than `except`, holds the share; `undefined` without one. */
    hold: (share: string, except?: string) => {
      const open = openGit(share, except);
      return open === undefined
        ? undefined
        : {id: open.id, phase: open.done.includes('drained') ? ('holding' as const) : ('draining' as const)};
    },
    tombstones,
    /** True when a purge of the share is recorded; without one, no caller does any extra work. */
    guards: (share: string) => openGit(share) !== undefined || tombstones(share).length > 0,
    isPurged,
    isPurgedHandoff,
    /** True when a write would store the text of a purged version of the share again, whatever path or header it has. */
    isPurgedContent: (share: string, uri: string, content: string | Uint8Array) =>
      isSharePurgedText(tombstones(share), uri, content),
    /** Notes what a purge waits for; `lastFailure` is the code of the failure that it tries again after. */
    wait: (id: string, reason: TeamMemoryPurgeWait | undefined, lastFailure?: string) => {
      if (reason === undefined) waits.delete(id);
      else waits.set(id, {reason, ...(lastFailure === undefined ? {} : {lastFailure})});
    },
    waitingFor: (id: string) => waits.get(id),
    /** Why old versions stay in the history of the share; a version that is too large to read comes first. */
    pendingRewriteCause: (share: string) => {
      const pending = EffectArray.map([...pendingRewrites(share).values()], ({record}) => record);
      if (EffectArray.some(pending, record => record.tooLarge === true)) return 'too-large' as const;
      return EffectArray.some(pending, record => record.rewriteFailure !== undefined)
        ? ('rewrite-failed' as const)
        : ('rejected' as const);
    },
    shareStatus: (share: string): TeamMemorySharePurgeStatus => {
      const open = unfinished(share);
      const wait = open === undefined ? undefined : waits.get(open.id);
      const pending = pendingRewrites(share).size;
      return {
        ...(open === undefined
          ? {}
          : {
              purge: {
                id: open.id,
                state: wait === undefined ? 'in-progress' : 'waiting',
                ...(wait === undefined ? {} : {waitingFor: wait.reason}),
                ...(wait?.lastFailure === undefined ? {} : {lastFailure: wait.lastFailure}),
              },
            }),
        ...(pending === 0 ? {} : {pendingRewrites: pending}),
      };
    },
    noteReturned: (entry: TeamMemoryReturnedPurge) =>
      Effect.andThen(
        Effect.sync(() => returned.set(`${entry.share}\0${entry.path}`, entry)),
        Queue.offer(signal, undefined),
      ),
    clearReturned: (share: string, relativePath: string) => returned.delete(`${share}\0${relativePath}`),
    returned: (): readonly TeamMemoryReturnedPurge[] => [...returned.values()],
    signal,
  };
});

export type TeamMemoryPurgeRegistry = Effect.Success<typeof makeTeamMemoryPurgeRegistry>;
