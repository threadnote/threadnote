import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path, String as EffectString} from 'effect';
import {describe, expect, it} from 'vitest';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {
  decodeSharePurgeTombstones,
  encodeSharePurgeTombstones,
  isSharePurgedText,
  MAX_SHARE_PURGE_TOMBSTONE_BYTES,
  matchSharePurgeTombstone,
  mergeSharePurgeTombstones,
  readSharePurgeTombstones,
  SHARE_PURGE_TOMBSTONE_FILE,
  sharePurgedVersion,
  sharePurgePathHash,
  type SharePurgeTombstone,
} from '@threadnote/threadnote/share/purge_tombstone';

const HEAD = EffectString.repeat(40)('a');
const PATH = 'durable/projects/demo/leaked.md';
const uri = (path: string) => `threadnote://user/someone/memories/shared/docs/${path}`;
const memory = (text: string, updated = '2026-01-01T00:00:00.000Z') =>
  `MEMORY\nkind: durable\nstatus: active\nproject: demo\ntopic: leaked\nupdated_at: ${updated}\n\n${text}\n`;
const version = (text: string) => sharePurgedVersion(uri(PATH), memory(text));
const tombstone = (
  texts: readonly string[],
  purgedAt: number,
  extra: Partial<SharePurgeTombstone> = {},
): SharePurgeTombstone => ({
  pathHash: sharePurgePathHash(PATH),
  purgedAt,
  versions: EffectArray.map(texts, version),
  ...extra,
});

describe('share purge tombstones', () => {
  it('round-trips without the path or the text', () => {
    const entries = mergeSharePurgeTombstones([], [tombstone(['one', 'two'], 5, {pendingRewrite: {onto: HEAD}})]);
    const text = encodeSharePurgeTombstones(entries);
    expect(decodeSharePurgeTombstones(text)).toEqual(entries);
    expect(encodeSharePurgeTombstones(decodeSharePurgeTombstones(text) ?? [])).toBe(text);
    for (const word of ['leaked', 'demo', 'one\n']) expect(text).not.toContain(word);
    for (const damaged of ['', '{}', '{"version":2,"entries":[]}', EffectString.slice(0, -5)(text)])
      expect(decodeSharePurgeTombstones(damaged)).toBeUndefined();
  });

  it('merges a file that names one path very often in linear work', () => {
    const entries = EffectArray.makeBy(12_000, index => ({
      pathHash: sharePurgePathHash(PATH),
      purgedAt: index % 7,
      versions: [{fileDigest: EffectString.padStart(64, '0')(((index * 7919) % 12_000).toString(16))}],
    }));
    const started = performance.now();
    const merged = mergeSharePurgeTombstones(entries, []);
    expect(merged[0]?.versions).toHaveLength(12_000);
    expect(merged[0]?.purgedAt).toBe(6);
    // Merging the whole list again for each entry takes far longer than this, also on a fast machine.
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it('merges the versions of a path, and the later purge decides its time and its pending rewrite', () => {
    const older = tombstone(['one', 'two'], 5, {pendingRewrite: {onto: HEAD}});
    const newer = tombstone(['two', 'three'], 9);
    for (const merged of [mergeSharePurgeTombstones([older], [newer]), mergeSharePurgeTombstones([newer], [older])]) {
      expect(merged).toHaveLength(1);
      expect(merged[0]?.versions).toHaveLength(3);
      expect(merged[0]).toMatchObject({purgedAt: 9});
      expect(merged[0]).not.toHaveProperty('pendingRewrite');
    }
  });

  it('matches by path plus digest, so new text at the same path and the same text at another path do not match', () => {
    const entries = [tombstone(['one', 'two'], 5)];
    expect(matchSharePurgeTombstone(entries, PATH, memory('one'))).toBe(entries[0]);
    expect(matchSharePurgeTombstone(entries, PATH, new TextEncoder().encode(memory('two')))).toBe(entries[0]);
    expect(matchSharePurgeTombstone(entries, PATH, memory('a new memory'))).toBeUndefined();
    expect(matchSharePurgeTombstone(entries, 'durable/projects/demo/other.md', memory('one'))).toBeUndefined();
  });

  it('knows the caller content of a purged version, also when only its metadata differs', () => {
    const entries = [tombstone(['one'], 5)];
    const again = sharePurgedVersion(uri('durable/projects/demo/other.md'), memory('one', '2026-02-02T00:00:00.000Z'));
    expect(again.fileDigest).not.toBe(entries[0]?.versions[0]?.fileDigest);
    expect(again.contentHash).toBe(entries[0]?.versions[0]?.contentHash);
    // Another status changes the caller content, but not the text.
    const superseded = EffectString.replace('status: active', 'status: superseded')(memory('one'));
    expect(sharePurgedVersion(uri(PATH), superseded).contentHash).not.toBe(again.contentHash);
    expect(isSharePurgedText(entries, uri(PATH), superseded)).toBe(true);
    expect(isSharePurgedText(entries, uri(PATH), memory('other'))).toBe(false);
    // A file that is no memory, with Windows line ends.
    expect(isSharePurgedText([tombstone(['one\n\ntwo'], 5)], uri(PATH), 'one\r\n\r\ntwo\r\n')).toBe(true);
    expect(
      isSharePurgedText([tombstone([''], 5)], uri(PATH), EffectString.replace('active', 'archived')(memory(''))),
    ).toBe(false);
  });

  effectIt.effect('a share without a usable file has no tombstone', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const worktree = yield* fs.makeTempDirectoryScoped({prefix: 'share-tombstone-'});
      expect(yield* readSharePurgeTombstones(worktree)).toEqual([]);
      yield* fs.writeFileString(path.join(worktree, SHARE_PURGE_TOMBSTONE_FILE), 'not json');
      expect(yield* readSharePurgeTombstones(worktree)).toEqual([]);
      const file = path.join(worktree, SHARE_PURGE_TOMBSTONE_FILE);
      yield* fs.remove(file);
      yield* fs.makeDirectory(file);
      expect(yield* readSharePurgeTombstones(worktree)).toEqual([]);
      yield* fs.remove(file, {recursive: true});
      const entries = [tombstone(['one'], 5)];
      // Whole JSON above the size limit.
      yield* fs.writeFileString(
        file,
        encodeSharePurgeTombstones(entries) + EffectString.repeat(MAX_SHARE_PURGE_TOMBSTONE_BYTES)(' '),
      );
      expect(yield* readSharePurgeTombstones(worktree)).toEqual([]);
      yield* fs.writeFileString(path.join(worktree, SHARE_PURGE_TOMBSTONE_FILE), encodeSharePurgeTombstones(entries));
      expect(yield* readSharePurgeTombstones(worktree)).toEqual(entries);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
