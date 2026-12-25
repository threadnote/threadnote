import {Array as EffectArray, Effect, String as EffectString} from 'effect';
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
  isPurgedVersion,
  MAX_SHARE_PURGE_TOMBSTONE_BYTES,
  mergeSharePurgeTombstones,
  SHARE_PURGE_TOMBSTONE_FILE,
  sharePurgedVersion,
  type SharePurgeTombstone,
} from './purge_tombstone.js';

/** The purge record of a share, as a Git path. */
export const RECORD_PATH = `:(top,literal)${SHARE_PURGE_TOMBSTONE_FILE}`;

/**
 * The tombstones in a commit, with one entry for each path; `undefined` when the file is damaged, too large or no
 * regular file. Anyone who pushes to the share can write it, so that alone does not stop a sync.
 */
export const committedTombstones = Effect.fn('share.committedPurgeTombstones')(function* (
  worktree: string,
  commit: string,
) {
  const entry = yield* gitRequired(worktree, ['ls-tree', '-l', commit, '--', RECORD_PATH]);
  if (entry === '') return [];
  const [, blob, size] = /^100(?:644|755) blob ([0-9a-f]+) +(\d+)\t/u.exec(entry) ?? [];
  if (blob === undefined || Number(size) > MAX_SHARE_PURGE_TOMBSTONE_BYTES) return undefined;
  const entries = decodeSharePurgeTombstones(yield* gitRequired(worktree, ['cat-file', 'blob', blob]));
  return entries === undefined ? undefined : mergeSharePurgeTombstones(entries, []);
});

/** The purges that the commits of a range recorded, also if a later commit deleted or replaced the record. */
export const recordedPurges = Effect.fn('share.recordedPurges')(function* (worktree: string, range: readonly string[]) {
  const commits = yield* gitRequired(worktree, ['rev-list', '--full-history', ...range, '--', RECORD_PATH]);
  const records = yield* Effect.forEach(EffectArray.filter(EffectString.split('\n')(commits), Boolean), commit =>
    Effect.map(committedTombstones(worktree, commit), record => record ?? []),
  );
  return mergeSharePurgeTombstones(EffectArray.flatten(records), []);
});

/** The purges that a commit knows. When its record is damaged or gone, the older records in its history count. */
const knownPurges = Effect.fn('share.knownPurges')(function* (worktree: string, commit: string) {
  const record = (yield* committedTombstones(worktree, commit)) ?? [];
  return record.length > 0 ? record : yield* recordedPurges(worktree, [commit]);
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

/** The hashes of a blob, which can be at any path. */
export const readVersion = (worktree: string, blob: string) =>
  Effect.map(readBlob(worktree, blob), content => sharePurgedVersion('threadnote://share/memory.md', content));

/**
 * The new versions, among these changes, that hold a purged text at any path: each blob with one of its paths. A copy can
 * have another header, so the hash of its text decides too.
 */
export const purgedTexts = Effect.fn('share.purgedTexts')(function* (
  worktree: string,
  tombstones: readonly SharePurgeTombstone[],
  changes: readonly GitRawChange[],
) {
  const versions = EffectArray.flatMap(tombstones, entry => entry.versions);
  const blobs = new Map<string, string>();
  if (tombstones.length > 0)
    for (const {blob, mode, path} of changes)
      if (mode !== GIT_MODE_SUBMODULE && !isAbsentBlob(blob)) blobs.set(blob, path);
  return new Map(
    yield* Effect.filter(
      [...blobs],
      ([blob]) => Effect.map(readVersion(worktree, blob), version => isPurgedVersion(versions, version)),
      // Each blob is one Git process.
      {concurrency: 8},
    ),
  );
});

/** Stops a push of `source` when one of its commits after `tip`, the head of the remote, holds a purged text. */
export const assertNoPurgedText = Effect.fn('share.assertNoPurgedText')(function* (
  worktree: string,
  tip: string,
  source: string,
) {
  const tombstones = yield* knownPurges(worktree, tip);
  if (tombstones.length === 0) return;
  const [path] = (yield* purgedTexts(worktree, tombstones, yield* rawLog(worktree, [source, `^${tip}`]))).values();
  if (path !== undefined)
    return yield* ShareOperationError.make({
      message: `The local commits of ${worktree} hold a text that the team purged, in ${shownPath(path)}, so Threadnote did not send them. Run \`threadnote share sync\`: it removes that text from the commits, then pushes your other changes.`,
      reason: 'push-failed',
    });
});
