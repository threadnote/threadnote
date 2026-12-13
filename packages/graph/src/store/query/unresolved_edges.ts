import {Effect} from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import {type CodeGraphRelation} from '../../types.js';
import {configureConnection} from '../session.js';
import {selectBaseSnapshotId} from './core.js';
import {
  CODE_GRAPH_UNRESOLVED_EDGE_NAME_LIMIT,
  CODE_GRAPH_UNRESOLVED_EDGE_SCAN_ROW_LIMIT,
  codeGraphUnresolvedEdgesToNamesQueryStatement,
} from './traversal.js';

export const selectUnresolvedEdgeScan = Effect.fn('codeGraph.selectUnresolvedEdgeScan')(function* (
  snapshotId: string,
  names: readonly string[],
  relations: readonly CodeGraphRelation[],
  rowLimit = CODE_GRAPH_UNRESOLVED_EDGE_SCAN_ROW_LIMIT,
) {
  const truncated = new Set(names).size > CODE_GRAPH_UNRESOLVED_EDGE_NAME_LIMIT;
  if (names.length === 0 || relations.length === 0) return {found: false, bounded: false};
  const sql = yield* SqlClient.SqlClient;
  yield* configureConnection(sql);
  const baseSnapshotId = yield* selectBaseSnapshotId(sql, snapshotId);
  const statement = codeGraphUnresolvedEdgesToNamesQueryStatement(
    snapshotId,
    baseSnapshotId,
    names,
    relations,
    rowLimit,
  );
  const rows = yield* sql.unsafe<Record<'base_found' | 'base_scanned' | 'current_found' | 'current_scanned', number>>(
    statement.text,
    statement.parameters,
  );
  const row = rows[0];
  return {
    found: row?.current_found === 1 || row?.base_found === 1,
    bounded: truncated || (row?.current_scanned ?? 0) > rowLimit || (row?.base_scanned ?? 0) > rowLimit,
  };
});
