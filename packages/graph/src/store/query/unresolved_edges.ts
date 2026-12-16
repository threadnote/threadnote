import {Array as EffectArray, Effect} from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import {type CodeGraphRelation} from '../../types.js';
import {configureConnection} from '../session.js';
import {selectBaseSnapshotId} from './core.js';
import {CODE_GRAPH_UNRESOLVED_SIMPLE_NAME_INDEX} from './indexes.js';
import {
  codeGraphUnresolvedEdgesToNamesQueryStatement,
  codeGraphUnresolvedImportersQueryStatement,
} from './traversal.js';

/**
 * Whether an unresolved edge of one of the relations names one of the simple names. A read-only connection never runs
 * the schema initializer, so a database from before receipt revision 10 can lack the index: that gives
 * `index-pending` instead of a full edge scan.
 */
export const selectUnresolvedEdgeToNames = Effect.fn('codeGraph.selectUnresolvedEdgeToNames')(function* (
  snapshotId: string,
  names: readonly string[],
  relations: readonly CodeGraphRelation[],
) {
  if (names.length === 0 || relations.length === 0) return 'absent' as const;
  const sql = yield* SqlClient.SqlClient;
  yield* configureConnection(sql);
  // One read transaction keeps the index check and the INDEXED BY lookup on the same schema.
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const index = yield* sql<{readonly present: number}>`
        SELECT 1 AS present FROM sqlite_master
        WHERE type = 'index' AND name = ${CODE_GRAPH_UNRESOLVED_SIMPLE_NAME_INDEX} LIMIT 1
      `;
      if (index.length === 0) return 'index-pending' as const;
      const baseSnapshotId = yield* selectBaseSnapshotId(sql, snapshotId);
      const statement = codeGraphUnresolvedEdgesToNamesQueryStatement(
        snapshotId,
        baseSnapshotId,
        [...new Set(names)],
        [...new Set(relations)],
      );
      const rows = yield* sql.unsafe<Record<'found', number>>(statement.text, statement.parameters);
      return rows[0]?.found === 1 ? ('found' as const) : ('absent' as const);
    }),
  );
});

/**
 * Unresolved imports whose specifier ends with one of the simple names, such as `/css` for `../../plugins/css`. Without
 * the simple-name index the read is empty instead of a full edge scan.
 */
export const selectUnresolvedImporters = Effect.fn('codeGraph.selectUnresolvedImporters')(function* (
  snapshotId: string,
  names: readonly string[],
  limit: number,
) {
  if (names.length === 0) return [];
  const sql = yield* SqlClient.SqlClient;
  yield* configureConnection(sql);
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const index = yield* sql<{readonly present: number}>`
        SELECT 1 AS present FROM sqlite_master
        WHERE type = 'index' AND name = ${CODE_GRAPH_UNRESOLVED_SIMPLE_NAME_INDEX} LIMIT 1
      `;
      if (index.length === 0) return [];
      const baseSnapshotId = yield* selectBaseSnapshotId(sql, snapshotId);
      const statement = codeGraphUnresolvedImportersQueryStatement(
        snapshotId,
        baseSnapshotId,
        [...new Set(names)],
        limit,
      );
      const rows = yield* sql.unsafe<{readonly evidence_path: string; readonly target_name: string}>(
        statement.text,
        statement.parameters,
      );
      return EffectArray.map(rows, row => ({path: row.evidence_path, specifier: row.target_name}));
    }),
  );
});
