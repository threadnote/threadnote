import {Array as EffectArray, Effect} from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import {type CodeGraphRelation} from '../../types.js';
import {configureConnection} from '../session.js';
import {selectBaseSnapshotId} from './core.js';
import {codeGraphUnresolvedEdgesToNamesQueryStatement} from './traversal.js';

/** Names bound in one lookup statement, well below SQLite's host-parameter limit. */
const UNRESOLVED_EDGE_NAME_CHUNK_SIZE = 256;

/** Whether an unresolved edge of one of the relations names one of the simple names in its last segment. */
export const selectHasUnresolvedEdgeToNames = Effect.fn('codeGraph.selectHasUnresolvedEdgeToNames')(function* (
  snapshotId: string,
  names: readonly string[],
  relations: readonly CodeGraphRelation[],
) {
  if (names.length === 0 || relations.length === 0) return false;
  const sql = yield* SqlClient.SqlClient;
  yield* configureConnection(sql);
  const baseSnapshotId = yield* selectBaseSnapshotId(sql, snapshotId);
  const uniqueRelations = [...new Set(relations)];
  for (const chunk of EffectArray.chunksOf([...new Set(names)], UNRESOLVED_EDGE_NAME_CHUNK_SIZE)) {
    const statement = codeGraphUnresolvedEdgesToNamesQueryStatement(snapshotId, baseSnapshotId, chunk, uniqueRelations);
    const rows = yield* sql.unsafe<Record<'found', number>>(statement.text, statement.parameters);
    if (rows[0]?.found === 1) return true;
  }
  return false;
});
