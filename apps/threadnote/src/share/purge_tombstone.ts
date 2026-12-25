import {Array as EffectArray, Effect, FileSystem, Option, Order, Path, Schema} from 'effect';
import * as EffectString from 'effect/String';
import {memoryRecordCallerContentHash} from '@threadnote/memory/content-hash';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {SHARE_PURGE_TOMBSTONE_FILE, ShareOperationError} from './core.js';

export {SHARE_PURGE_TOMBSTONE_FILE} from './core.js';

/** A larger tombstone file is damaged: thousands of purges fit in it. */
export const MAX_SHARE_PURGE_TOMBSTONE_BYTES = 4 * 1024 * 1024;

const Digest = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
export const GIT_COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
const CommitId = Schema.String.check(Schema.isPattern(GIT_COMMIT_ID));

/**
 * One purged version of a memory, by hash only. `fileDigest` is the SHA-256 of the file bytes; the Git checks compare
 * it. `contentHash` is the caller content hash, which a `remember_context` is checked against. `bodyHash` is the hash of
 * the text alone, so it also finds a copy with another status, relation or code link, or without a header. A version
 * that does not parse as a memory has no `contentHash`. An empty text has no `bodyHash`, because all empty memories would
 * match it, and the records of an older server have none.
 */
export const SharePurgedVersionSchema = Schema.Struct({
  fileDigest: Digest,
  contentHash: Schema.optionalKey(Digest),
  bodyHash: Schema.optionalKey(Digest),
});
export type SharePurgedVersion = typeof SharePurgedVersionSchema.Type;

/**
 * The tombstone of one purged path. `pendingRewrite` is set while the remote still holds the old history, because it
 * rejected the forced push: `onto` is the remote head that the deletion was committed on, so the versions in it and in
 * the commits before it are known and are not a new return of the memory.
 */
const TombstoneEntry = Schema.Struct({
  pathHash: Digest,
  versions: Schema.Array(SharePurgedVersionSchema),
  /** When the path was purged last, in epoch milliseconds. */
  purgedAt: Schema.Finite,
  pendingRewrite: Schema.optionalKey(Schema.Struct({onto: CommitId})),
});
export type SharePurgeTombstone = typeof TombstoneEntry.Type;

const TombstoneFile = Schema.Struct({version: Schema.Literal(1), entries: Schema.Array(TombstoneEntry)});
const decodeFile = Schema.decodeUnknownOption(Schema.fromJsonString(TombstoneFile));

/** The hash of a path in a share. It names the path alone, so the server and each laptop clone compute the same one. */
export const sharePurgePathHash = (relativePath: string) =>
  sha256HexSync(`threadnote-share-purge-path-v1\0${relativePath}`);

/** The file digest of a version: the SHA-256 of its bytes. */
export const sharePurgeFileDigest = (content: string | Uint8Array) =>
  sha256HexSync(typeof content === 'string' ? new TextEncoder().encode(content) : content);

const bodyHash = (body: string) => {
  const text = EffectString.trim(body);
  return text === '' ? {} : {bodyHash: sha256HexSync(`threadnote-share-purge-body-v1\0${text}`)};
};

/** The hashes of one version of a memory. `uri` only lets the document parse; it is not in any hash. */
export const sharePurgedVersion = (uri: string, content: string | Uint8Array): SharePurgedVersion => {
  const text = typeof content === 'string' ? content : new TextDecoder().decode(content);
  const record = Option.getOrUndefined(Option.liftThrowable(() => parseMemoryDocument(uri, text))());
  return {
    fileDigest: sharePurgeFileDigest(content),
    ...(record === undefined ? {} : {contentHash: memoryRecordCallerContentHash(record)}),
    ...bodyHash(record?.body ?? text),
  };
};

/** The union of two version lists, one entry per file digest; a known hash wins over an absent one. */
export const mergeSharePurgedVersions = (
  left: readonly SharePurgedVersion[],
  right: readonly SharePurgedVersion[],
): readonly SharePurgedVersion[] => {
  const merged = new Map<string, SharePurgedVersion>();
  for (const version of [...left, ...right])
    merged.set(version.fileDigest, {...version, ...merged.get(version.fileDigest)});
  return EffectArray.sort(
    [...merged.values()],
    Order.mapInput(Order.String, (version: SharePurgedVersion) => version.fileDigest),
  );
};

/** Decodes the tombstone file; `undefined` when it does not parse. */
export const decodeSharePurgeTombstones = (text: string): readonly SharePurgeTombstone[] | undefined =>
  Option.getOrUndefined(Option.map(decodeFile(text), file => file.entries));

/** The file text of a tombstone list, sorted and with fixed key order, so the same entries give the same bytes. */
export const encodeSharePurgeTombstones = (entries: readonly SharePurgeTombstone[]) =>
  `${JSON.stringify(
    {
      entries: EffectArray.map(mergeSharePurgeTombstones(entries, []), entry => ({
        pathHash: entry.pathHash,
        purgedAt: entry.purgedAt,
        versions: EffectArray.map(entry.versions, version => ({
          fileDigest: version.fileDigest,
          ...(version.contentHash === undefined ? {} : {contentHash: version.contentHash}),
          ...(version.bodyHash === undefined ? {} : {bodyHash: version.bodyHash}),
        })),
        ...(entry.pendingRewrite === undefined ? {} : {pendingRewrite: {onto: entry.pendingRewrite.onto}}),
      })),
      version: 1,
    },
    undefined,
    2,
  )}\n`;

/**
 * Merges two tombstone lists, one entry per path. The versions are united, and the entry of the later purge decides
 * the purge time and the pending rewrite; at the same time, `right` decides.
 */
export const mergeSharePurgeTombstones = (
  left: readonly SharePurgeTombstone[],
  right: readonly SharePurgeTombstone[],
): readonly SharePurgeTombstone[] => {
  // The versions of a path are merged once, at the end: a file can name one path very often.
  const merged = new Map<string, {latest: SharePurgeTombstone; readonly versions: SharePurgedVersion[]}>();
  for (const entry of [...left, ...right]) {
    const known = merged.get(entry.pathHash);
    if (known === undefined) {
      merged.set(entry.pathHash, {latest: entry, versions: [...entry.versions]});
      continue;
    }
    if (known.latest.purgedAt <= entry.purgedAt) known.latest = entry;
    for (const version of entry.versions) known.versions.push(version);
  }
  return EffectArray.sort(
    EffectArray.map([...merged.values()], ({latest, versions}): SharePurgeTombstone => ({
      ...latest,
      versions: mergeSharePurgedVersions(versions, []),
    })),
    Order.mapInput(Order.String, (entry: SharePurgeTombstone) => entry.pathHash),
  );
};

/** The tombstone entry that a file matches: its path and the digest of its content, or `undefined`. */
export const matchSharePurgeTombstone = (
  entries: readonly SharePurgeTombstone[],
  relativePath: string,
  content: string | Uint8Array,
): SharePurgeTombstone | undefined => {
  if (entries.length === 0) return undefined;
  const pathHash = sharePurgePathHash(relativePath);
  const entry = Option.getOrUndefined(EffectArray.findFirst(entries, candidate => candidate.pathHash === pathHash));
  if (entry === undefined) return undefined;
  const digest = sharePurgeFileDigest(content);
  return EffectArray.some(entry.versions, version => version.fileDigest === digest) ? entry : undefined;
};

/** True when a caller content hash is the one of any purged version of the share, whatever path it had. */
export const isSharePurgedContentHash = (entries: readonly SharePurgeTombstone[], contentHash: string) =>
  EffectArray.some(entries, entry => EffectArray.some(entry.versions, version => version.contentHash === contentHash));

/** True when a version has the bytes or the text of one of these purged versions. */
export const isPurgedVersion = (versions: readonly SharePurgedVersion[], version: SharePurgedVersion) =>
  EffectArray.some(
    versions,
    purged =>
      purged.fileDigest === version.fileDigest ||
      (purged.contentHash !== undefined && purged.contentHash === version.contentHash) ||
      (purged.bodyHash !== undefined && purged.bodyHash === version.bodyHash),
  );

/** True when a content is a purged text of the share, whatever path it had. */
export const isSharePurgedText = (
  entries: readonly SharePurgeTombstone[],
  uri: string,
  content: string | Uint8Array,
) => {
  const version = sharePurgedVersion(uri, content);
  return EffectArray.some(entries, entry => isPurgedVersion(entry.versions, version));
};

/**
 * The tombstones in a share worktree: an empty list without the file. A file that does not parse, that is no regular
 * file, or that is too large also gives an empty list, with a warning: anyone who pushes to the share can damage it, and
 * that must not stop the share.
 */
export const readSharePurgeTombstones = Effect.fn('share.readPurgeTombstones')(function* (worktree: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(worktree, SHARE_PURGE_TOMBSTONE_FILE);
  const info = yield* fs.lstat(file).pipe(Effect.option);
  if (Option.isNone(info)) return [] as readonly SharePurgeTombstone[];
  const text =
    info.value.type === 'File' && info.value.size <= MAX_SHARE_PURGE_TOMBSTONE_BYTES
      ? yield* fs.readFileString(file).pipe(Effect.option)
      : Option.none<string>();
  const entries = Option.getOrUndefined(Option.map(text, decodeSharePurgeTombstones));
  if (entries === undefined) yield* Effect.logWarning('The purge tombstone file of a share cannot be read.');
  return entries ?? [];
});

/** Refuses to write a version that the team purged: a personal copy of it can still be on this computer. */
export const assertNotPurged = Effect.fn('share.assertNotPurged')(function* (
  worktree: string,
  memory: {readonly content: string; readonly uri: string},
) {
  const entries = yield* readSharePurgeTombstones(worktree);
  if (entries.length > 0 && isSharePurgedText(entries, memory.uri, memory.content))
    return yield* ShareOperationError.make({
      message: `The team purged this text of ${memory.uri}, so Threadnote does not publish it again. Change the text, and delete your personal copies of it.`,
    });
});
