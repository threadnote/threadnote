import {Array as EffectArray, Effect, Queue} from 'effect';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {
  isSharePurgedContentHash,
  matchSharePurgeTombstone,
  mergeSharePurgeTombstones,
  sharePurgePathHash,
  type SharePurgeTombstone,
} from '../share/purge_tombstone.js';
import type {TeamMemoryPurgeRecord} from './write_journal.js';

/** The hash of a memory URI that a purge record, a log line and the purge status carry instead of the URI. */
export const teamMemoryPurgeUriHash = (uri: string) => sha256HexSync(`threadnote-purge-uri-v1\0${uri}`);

/** What an unfinished purge waits for, as a bounded code. */
export type TeamMemoryPurgeWait = 'git-remote' | 'object-store' | 'pending-restores' | 'retry' | 'share';

/** The purge part of a share status. */
export interface TeamMemorySharePurgeStatus {
  readonly purge?: {
    readonly id: string;
    readonly state: 'in-progress' | 'waiting';
    readonly waitingFor?: TeamMemoryPurgeWait;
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

/**
 * What the writer knows about purges, in memory: the purge records of the journal and the object store, and the
 * tombstones of each share worktree. Every way into the store, the change feed, a snapshot, a conflict record and a
 * restore asks it, so a purged version never comes back, also while a purge is not finished. It does no I/O.
 */
export const makeTeamMemoryPurgeRegistry = Effect.gen(function* () {
  const records = new Map<string, TeamMemoryPurgeRecord>();
  const waits = new Map<string, TeamMemoryPurgeWait>();
  /**
   * The purges that can no longer fail without an effect. A new purge that still drains the share keeps nothing out:
   * when it times out, it changed nothing.
   */
  const armed = new Set<string>();
  /** The tombstone file of each served share. */
  const files = new Map<string, readonly SharePurgeTombstone[]>();
  /** The file merged with the purge records, by share; dropped when either changes. */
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

  const tombstones = (share: string): readonly SharePurgeTombstone[] => {
    const known = merged.get(share);
    if (known !== undefined) return known;
    const recorded = EffectArray.flatMap(guarding(), record =>
      record.kind === 'durable' && record.share === share
        ? EffectArray.map(record.entries, (entry): SharePurgeTombstone => ({
            pathHash: entry.pathHash,
            purgedAt: record.startedAt,
            versions: entry.versions,
          }))
        : [],
    );
    const all = mergeSharePurgeTombstones(mergeSharePurgeTombstones([], recorded), files.get(share) ?? []);
    merged.set(share, all);
    return all;
  };

  /** The purge of a share whose Git step is not finished. */
  const openGit = (share: string) =>
    EffectArray.filter(
      [...records.values()],
      record =>
        record.kind === 'durable' &&
        record.share === share &&
        record.outcome === undefined &&
        !record.done.includes('cleaned'),
    )[0];

  const names = (record: TeamMemoryPurgeRecord, pathHash: string) =>
    EffectArray.some(record.entries, entry => entry.pathHash === pathHash);

  /** True for content of a share path that the writer must not serve, store or upload. */
  const isPurged = (share: string, relativePath: string, content: string | Uint8Array) => {
    const open = openGit(share);
    // Until the remote has the rewritten history, nothing at the path can be a new memory.
    if (
      open !== undefined &&
      armed.has(open.id) &&
      open.mode === 'path' &&
      !open.done.includes('pushed') &&
      names(open, sharePurgePathHash(relativePath))
    )
      return true;
    return matchSharePurgeTombstone(tombstones(share), relativePath, content) !== undefined;
  };

  /**
   * Like `isPurged`, for volume recovery of a handoff, which has no tombstone file. Its path is its URI. `sequence` is
   * the change-feed position that the content comes from: content from after the purge is a new handoff. A purge that
   * ended left no old object to restore from.
   */
  const isPurgedHandoff = (uri: string, content: string, sequence: number) =>
    EffectArray.some(guarding(), record => {
      if (record.kind !== 'handoff' || record.outcome !== undefined) return false;
      if (record.sequence !== undefined && sequence > record.sequence) return false;
      if (!record.done.includes('deleted') && record.mode === 'path' && names(record, sharePurgePathHash(uri)))
        return true;
      return (
        matchSharePurgeTombstone(
          EffectArray.map(record.entries, entry => ({...entry, purgedAt: record.startedAt})),
          uri,
          content,
        ) !== undefined
      );
    });

  return {
    /** Every record, oldest first. */
    all: (): readonly TeamMemoryPurgeRecord[] => [...records.values()],
    arm,
    get: (id: string) => records.get(id),
    set,
    /** The unfinished purge of a share, whatever step it is in. */
    unfinished: (share: string) =>
      EffectArray.filter([...records.values()], record => record.share === share && record.outcome === undefined)[0],
    openGit,
    tombstones,
    /** True when the share has a tombstone or a purge; without one, no caller does any extra work. */
    guards: (share: string) => openGit(share) !== undefined || tombstones(share).length > 0,
    /** Takes over the tombstone file of a share worktree after HEAD moved. */
    setTombstones: (share: string, entries: readonly SharePurgeTombstone[]) => {
      files.set(share, entries);
      merged.delete(share);
    },
    isPurged,
    isPurgedHandoff,
    /** True when a write would store the content of a purged version of the share again. */
    isPurgedContent: (share: string, contentHash: string) => isSharePurgedContentHash(tombstones(share), contentHash),
    wait: (id: string, reason: TeamMemoryPurgeWait | undefined) => {
      if (reason === undefined) waits.delete(id);
      else waits.set(id, reason);
    },
    waitingFor: (id: string) => waits.get(id),
    shareStatus: (share: string): TeamMemorySharePurgeStatus => {
      const open = EffectArray.filter(
        [...records.values()],
        record => record.share === share && record.outcome === undefined,
      )[0];
      const waitingFor = open === undefined ? undefined : waits.get(open.id);
      const pendingRewrites = EffectArray.filter(
        files.get(share) ?? [],
        entry => entry.pendingRewrite !== undefined,
      ).length;
      return {
        ...(open === undefined
          ? {}
          : {
              purge: {
                id: open.id,
                state: waitingFor === undefined ? 'in-progress' : 'waiting',
                ...(waitingFor === undefined ? {} : {waitingFor}),
              },
            }),
        ...(pendingRewrites === 0 ? {} : {pendingRewrites}),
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
