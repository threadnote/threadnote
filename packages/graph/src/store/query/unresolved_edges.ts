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
 * Run a lookup through the simple-name index. A read-only connection never runs the schema initializer, so a database
 * from before receipt revision 10 can lack the index: that gives `pending` instead of a full edge scan.
 */
const withSimpleNameIndex = Effect.fnUntraced(function* <Found, Pending, E, R>(
  snapshotId: string,
  pending: Pending,
  lookup: (sql: SqlClient.SqlClient, baseSnapshotId: string | undefined) => Effect.Effect<Found, E, R>,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* configureConnection(sql);
  // One read transaction keeps the index check and the INDEXED BY lookup on the same schema.
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const index = yield* sql<{readonly present: number}>`
        SELECT 1 AS present FROM sqlite_master
        WHERE type = 'index' AND name = ${CODE_GRAPH_UNRESOLVED_SIMPLE_NAME_INDEX} LIMIT 1
      `;
      return index.length === 0 ? pending : yield* lookup(sql, yield* selectBaseSnapshotId(sql, snapshotId));
    }),
  );
});

/** Whether an unresolved edge of one of the relations names one of the simple names; `index-pending` without the index. */
export const selectUnresolvedEdgeToNames = Effect.fn('codeGraph.selectUnresolvedEdgeToNames')(function* (
  snapshotId: string,
  names: readonly string[],
  relations: readonly CodeGraphRelation[],
) {
  if (names.length === 0 || relations.length === 0) return 'absent' as const;
  return yield* withSimpleNameIndex(snapshotId, 'index-pending' as const, (sql, baseSnapshotId) => {
    const statement = codeGraphUnresolvedEdgesToNamesQueryStatement(
      snapshotId,
      baseSnapshotId,
      [...new Set(names)],
      [...new Set(relations)],
    );
    return Effect.map(sql.unsafe<Record<'found', number>>(statement.text, statement.parameters), rows =>
      rows[0]?.found === 1 ? ('found' as const) : ('absent' as const),
    );
  });
});

/**
 * Unresolved relative imports whose specifier ends with one of the simple names, such as `/css` for `../../plugins/css`;
 * `index-pending` without the index.
 */
export const selectUnresolvedImporters = Effect.fn('codeGraph.selectUnresolvedImporters')(function* (
  snapshotId: string,
  names: readonly string[],
  limit: number,
) {
  if (names.length === 0) return [];
  return yield* withSimpleNameIndex(snapshotId, 'index-pending' as const, (sql, baseSnapshotId) => {
    const statement = codeGraphUnresolvedImportersQueryStatement(
      snapshotId,
      baseSnapshotId,
      [...new Set(names)],
      limit,
    );
    return Effect.map(
      sql.unsafe<{readonly evidence_path: string; readonly target_name: string}>(statement.text, statement.parameters),
      EffectArray.map(row => ({path: row.evidence_path, specifier: row.target_name})),
    );
  });
});
