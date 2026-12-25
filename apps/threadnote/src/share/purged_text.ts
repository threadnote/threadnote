import {Array as EffectArray, Effect} from 'effect';
import {runBinaryCommandEffect} from '@threadnote/platform/command';
import {shownPath, ShareOperationError} from './core.js';
import {
  GIT_LOG_CONFIG,
  GIT_MODE_SUBMODULE,
  GIT_RAW_CHANGES,
  GIT_SUBMODULES_AS_ENTRIES,
  type GitRawChange,
  gitRequired,
  isAbsentBlob,
  parseRawChanges,
  SHARE_GIT_MAX_BLOB_BYTES,
} from './git.js';
import {
  decodeSharePurgeTombstones,
  isSharePurgedContentHash,
  MAX_SHARE_PURGE_TOMBSTONE_BYTES,
  mergeSharePurgeTombstones,
  SHARE_PURGE_TOMBSTONE_FILE,
  sharePurgedVersion,
  type SharePurgeTombstone,
} from './purge_tombstone.js';

/**
 * The tombstones in a commit, with one entry for each path; `undefined` when the file is damaged, too large or no
 * regular file. Anyone who pushes to the share can write it, so that alone does not stop a sync.
 */
export const committedTombstones = Effect.fn('share.committedPurgeTombstones')(function* (
  worktree: string,
  commit: string,
) {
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

/** Every change of the commits in a range, for a merge against each parent. */
export const rawLog = (worktree: string, range: readonly string[]) =>
  Effect.map(
    gitRequired(worktree, [
      ...GIT_LOG_CONFIG,
      'log',
      '-m',
      ...GIT_RAW_CHANGES,
      GIT_SUBMODULES_AS_ENTRIES,
      '--format=',
      ...range,
    ]),
    parseRawChanges,
  );

/** The content, not as text: a digest is the one of the bytes. */
export const readBlob = (worktree: string, object: string) =>
  Effect.map(
    runBinaryCommandEffect('git', ['-C', worktree, 'cat-file', 'blob', object], {
      maxOutputBytes: SHARE_GIT_MAX_BLOB_BYTES,
    }),
    ({stdout}) => stdout,
  );

/**
 * The new versions, among these changes, that hold a purged text at any path. A copy can have another header, so the
 * content hash decides too.
 */
export const purgedTexts = Effect.fn('share.purgedTexts')(function* (
  worktree: string,
  tombstones: readonly SharePurgeTombstone[],
  changes: readonly GitRawChange[],
) {
  const digests = new Set(
    EffectArray.flatMap(tombstones, entry => EffectArray.map(entry.versions, version => version.fileDigest)),
  );
  const blobs = new Map<string, string>();
  if (digests.size > 0)
    for (const {blob, mode, path} of changes)
      if (mode !== GIT_MODE_SUBMODULE && !isAbsentBlob(blob)) blobs.set(blob, path);
  const purged = yield* Effect.filter([...blobs.keys()], blob =>
    Effect.map(readBlob(worktree, blob), content => {
      const {contentHash, fileDigest} = sharePurgedVersion('threadnote://share/memory.md', content);
      return (
        digests.has(fileDigest) || (contentHash !== undefined && isSharePurgedContentHash(tombstones, contentHash))
      );
    }),
  );
  return new Map(EffectArray.map(purged, blob => [blob, blobs.get(blob) ?? ''] as const));
});

/** Stops a push of `source` when one of its commits after `tip`, the head of the remote, holds a purged text. */
export const assertNoPurgedText = Effect.fn('share.assertNoPurgedText')(function* (
  worktree: string,
  tip: string,
  source: string,
) {
  const tombstones = (yield* committedTombstones(worktree, tip)) ?? [];
  if (tombstones.length === 0) return;
  const [path] = (yield* purgedTexts(worktree, tombstones, yield* rawLog(worktree, [source, `^${tip}`]))).values();
  if (path !== undefined)
    return yield* ShareOperationError.make({
      message: `The local commits of ${worktree} hold a text that the team purged, in ${shownPath(path)}, so Threadnote did not send them. Run \`threadnote share sync\`: it removes that text from the commits, then pushes your other changes.`,
      reason: 'push-failed',
    });
});
