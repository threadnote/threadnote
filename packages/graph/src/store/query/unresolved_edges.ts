import {Effect} from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import {type CodeGraphRelation} from '../../types.js';
import {configureConnection} from '../session.js';
import {selectBaseSnapshotId} from './core.js';
import {codeGraphUnresolvedEdgesToNamesQueryStatement} from './traversal.js';

/** Names checked in one unresolved-edge scan; a longer list makes the scan bounded. */
const UNRESOLVED_EDGE_NAME_LIMIT = 64;
/** Edge rows that one unresolved-edge scan reads from a snapshot and from its base. */
const UNRESOLVED_EDGE_SCAN_ROW_LIMIT = 300_000;

export const selectUnresolvedEdgeScan = Effect.fn('codeGraph.selectUnresolvedEdgeScan')(function* (
  snapshotId: string,
  names: readonly string[],
  relations: readonly CodeGraphRelation[],
  rowLimit = UNRESOLVED_EDGE_SCAN_ROW_LIMIT,
) {
  if (names.length === 0 || relations.length === 0) return {found: false, bounded: false};
  const uniqueNames = [...new Set(names)];
  const checkedNames = uniqueNames.slice(0, UNRESOLVED_EDGE_NAME_LIMIT);
  const effectiveRowLimit = Math.max(1, Math.floor(rowLimit));
  const sql = yield* SqlClient.SqlClient;
  yield* configureConnection(sql);
  const baseSnapshotId = yield* selectBaseSnapshotId(sql, snapshotId);
  const statement = codeGraphUnresolvedEdgesToNamesQueryStatement(
    snapshotId,
    baseSnapshotId,
    checkedNames,
    [...new Set(relations)],
    effectiveRowLimit,
  );
  const rows = yield* sql.unsafe<Record<'bounded' | 'found', number>>(statement.text, statement.parameters);
  const found = rows[0]?.found === 1;
  return {found, bounded: !found && (uniqueNames.length > checkedNames.length || rows[0]?.bounded === 1)};
});
