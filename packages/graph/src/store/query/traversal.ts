import {Array as EffectArray} from 'effect';
import {type CodeGraphProvenance, type CodeGraphRelation} from '../../types.js';
import {type CodeGraphSqlQueryStatement} from '../visualization_sql.js';
import {edgePriorityOrder, effectiveAdjacentEdgesCte} from './core.js';

export function codeGraphTraversalQueryStatement(
  snapshotId: string,
  baseSnapshotId: string | undefined,
  nodeIds: readonly string[],
  direction: 'both' | 'incoming' | 'outgoing',
  limit: number,
  allowedProvenances: readonly CodeGraphProvenance[],
): CodeGraphSqlQueryStatement {
  const safeLimit = Math.max(1, Math.min(5_000, Math.floor(limit)));
  const adjacent = effectiveAdjacentEdgesCte(
    snapshotId,
    baseSnapshotId,
    nodeIds,
    direction,
    allowedProvenances,
    safeLimit,
    'traversal',
  );
  return {
    parameters: [...adjacent.parameters, safeLimit],
    text: `${adjacent.text}
      SELECT id, source_id, target_id, relation, provenance, confidence FROM adjacent_edges
      ORDER BY ${edgePriorityOrder('adjacent_edges')}
      LIMIT ?`,
  };
}

export const CODE_GRAPH_EDGE_HYDRATION_BATCH_SIZE = 400;

export function codeGraphEdgesByIdsQueryStatement(
  snapshotId: string,
  baseSnapshotId: string | undefined,
  edgeIds: readonly string[],
): CodeGraphSqlQueryStatement {
  const ids = [...new Set(edgeIds)].slice(0, CODE_GRAPH_EDGE_HYDRATION_BATCH_SIZE);
  const placeholders = EffectArray.join(
    EffectArray.map(ids, () => '?'),
    ', ',
  );
  return {
    parameters: [snapshotId, ...ids, baseSnapshotId ?? '', ...ids, snapshotId, snapshotId],
    text: `SELECT current_edges.*
      FROM edges AS current_edges INDEXED BY sqlite_autoindex_edges_1
      WHERE current_edges.snapshot_id = ? AND current_edges.id IN (${placeholders})
      UNION ALL
      SELECT base_edges.*
      FROM edges AS base_edges INDEXED BY sqlite_autoindex_edges_1
      WHERE base_edges.snapshot_id = ? AND base_edges.id IN (${placeholders})
        AND NOT EXISTS (
          SELECT 1 FROM edges AS overrides
          WHERE overrides.snapshot_id = ? AND overrides.id = base_edges.id
        )
        AND NOT EXISTS (
          SELECT 1 FROM snapshot_edge_deletions AS deletions
          WHERE deletions.snapshot_id = ? AND deletions.edge_id = base_edges.id
        )`,
  };
}

/** Names checked in one unresolved-edge scan; a longer list makes the scan bounded. */
export const CODE_GRAPH_UNRESOLVED_EDGE_NAME_LIMIT = 64;
/** Edge rows that one unresolved-edge scan reads from a snapshot and from its base. */
export const CODE_GRAPH_UNRESOLVED_EDGE_SCAN_ROW_LIMIT = 300_000;

/**
 * Whether an unresolved edge of one relation names one of the simple names: its whole target name, or a suffix after
 * `.`, `:` or `#`, so that `obj.restore`, `Type::restore` and `this.#restore` match `restore`. Each snapshot reads at
 * most `rowLimit + 1` rows, so the scanned counts show whether the bound was reached.
 */
export function codeGraphUnresolvedEdgesToNamesQueryStatement(
  snapshotId: string,
  baseSnapshotId: string | undefined,
  names: readonly string[],
  relations: readonly CodeGraphRelation[],
  rowLimit: number,
): CodeGraphSqlQueryStatement {
  const nameList = [...new Set(names)].slice(0, CODE_GRAPH_UNRESOLVED_EDGE_NAME_LIMIT);
  const relationList = [...new Set(relations)];
  const relationPlaceholders = EffectArray.join(
    EffectArray.map(relationList, () => '?'),
    ', ',
  );
  const predicate = (alias: string) =>
    `${alias}.target_id IS NULL
        AND ${alias}.relation IN (${relationPlaceholders})
        AND (${EffectArray.join(
          EffectArray.map(
            nameList,
            () =>
              `${alias}.target_name = ? OR substr(${alias}.target_name, -(length(?) + 1)) IN ('.' || ?, ':' || ?, '#' || ?)`,
          ),
          ' OR ',
        )})`;
  const predicateParameters = [
    ...relationList,
    ...EffectArray.flatMap(nameList, name => EffectArray.replicate(name, 5)),
  ];
  const scanLimit = Math.max(1, Math.floor(rowLimit)) + 1;
  return {
    parameters: [
      ...predicateParameters,
      snapshotId,
      scanLimit,
      ...predicateParameters,
      snapshotId,
      snapshotId,
      baseSnapshotId ?? '',
      scanLimit,
    ],
    text: `SELECT current_scan.found AS current_found, current_scan.scanned AS current_scanned,
        base_scan.found AS base_found, base_scan.scanned AS base_scanned
      FROM (
        SELECT coalesce(max(matched), 0) AS found, count(*) AS scanned FROM (
          SELECT CASE WHEN ${predicate('current_edges')} THEN 1 ELSE 0 END AS matched
          FROM edges AS current_edges
          WHERE current_edges.snapshot_id = ?
          LIMIT ?
        )
      ) AS current_scan, (
        SELECT coalesce(max(matched), 0) AS found, count(*) AS scanned FROM (
          SELECT CASE WHEN ${predicate('base_edges')}
              AND NOT EXISTS (
                SELECT 1 FROM edges AS overrides
                WHERE overrides.snapshot_id = ? AND overrides.id = base_edges.id
              )
              AND NOT EXISTS (
                SELECT 1 FROM snapshot_edge_deletions AS deletions
                WHERE deletions.snapshot_id = ? AND deletions.edge_id = base_edges.id
              )
            THEN 1 ELSE 0 END AS matched
          FROM edges AS base_edges
          WHERE base_edges.snapshot_id = ?
          LIMIT ?
        )
      ) AS base_scan`,
  };
}
