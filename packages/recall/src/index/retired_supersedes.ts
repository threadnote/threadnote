import {Array as EffectArray, Effect, FileSystem} from 'effect';
import * as EffectString from 'effect/String';
import * as SqlClient from 'effect/sql/SqlClient';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {isMemoryId} from '@threadnote/memory/identity-alias';
import {deriveIndexedRecallMemoryLinks, retiredMemoryStillSupersedes} from '../memory/links.js';
import {stripRecallAnchor} from './lexical.js';
import {normalizedRecallRecordedAt} from './selection.js';

/** A file in a folder that the active index leaves out, such as an archived memory. */
export interface RetiredRecallSource {
  readonly path: string;
  readonly uri: string;
}

type RetiredSupersedesRow = readonly [string, string, string, string, string, string | null];

const RETIRED_READ_CONCURRENCY = 16;
const RETIRED_WRITE_BATCH_SIZE = 100;

/** The supersedes links that the retired memories keep. A file that cannot be read gives none. */
export const readRetiredSupersedes = Effect.fn('recall.readRetiredSupersedes')(function* (
  fs: FileSystem.FileSystem,
  sources: readonly RetiredRecallSource[],
) {
  const rows = yield* Effect.forEach(
    sources,
    source =>
      Effect.gen(function* () {
        const content = yield* fs.readFileString(source.path);
        // Almost no archived memory has such a link, so this keeps a full scan cheap.
        if (!EffectString.includes('supersedes')(content) || (yield* fs.realPath(source.path)) !== source.path) return [];
        const memory = parseMemoryDocument(source.uri, content);
        const memoryId = memory?.metadata.memoryId;
        if (memory === undefined || memoryId === undefined || !isMemoryId(memoryId)) return [];
        if (!retiredMemoryStillSupersedes(memory)) return [];
        return EffectArray.flatMap(
          deriveIndexedRecallMemoryLinks(memory).links,
          (link): readonly RetiredSupersedesRow[] =>
            link.relationType === 'supersedes'
              ? [
                  [
                    link.targetMemoryId,
                    link.targetLocatorDigest,
                    source.uri,
                    source.path,
                    memoryId,
                    normalizedRecallRecordedAt(memory.metadata.timestamp),
                  ],
                ]
              : [],
        );
      }).pipe(Effect.orElseSucceed((): readonly RetiredSupersedesRow[] => [])),
    {concurrency: RETIRED_READ_CONCURRENCY},
  );
  return EffectArray.flatten(rows);
});

/** A full scan replaces every row. A touched scan replaces only the rows of the URIs that changed. */
export const publishRetiredSupersedes = Effect.fn('recall.publishRetiredSupersedes')(function* (
  sql: SqlClient.SqlClient,
  rows: readonly RetiredSupersedesRow[],
  touchedUris: readonly string[] | undefined,
) {
  if (touchedUris === undefined) yield* sql.unsafe('DELETE FROM retired_supersedes');
  else
    for (const batch of EffectArray.chunksOf(EffectArray.map(touchedUris, stripRecallAnchor), RETIRED_WRITE_BATCH_SIZE))
      yield* sql`DELETE FROM retired_supersedes WHERE ${sql.in('source_uri', batch)}`;
  for (const batch of EffectArray.chunksOf(rows, RETIRED_WRITE_BATCH_SIZE))
    yield* sql.unsafe(
      `INSERT OR IGNORE INTO retired_supersedes (
        target_memory_id, target_locator_digest, source_uri, source_path, source_memory_id, recorded_at
      ) VALUES ${EffectArray.join(
        EffectArray.map(batch, () => '(?, ?, ?, ?, ?, ?)'),
        ', ',
      )}`,
      batch.flat(),
    );
});
