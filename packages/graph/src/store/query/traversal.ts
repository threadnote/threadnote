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

const UNRESOLVED_NAME_LIMIT = 200;

/**
 * Whether an unresolved edge of one relation names one of the simple names: its whole target name or the last
 * `.`- or `:`-separated segment, so that `obj.restore` and `Type::restore` match `restore`.
 */
export function codeGraphUnresolvedEdgesToNamesQueryStatement(
  snapshotId: string,
  baseSnapshotId: string | undefined,
  names: readonly string[],
  relations: readonly CodeGraphRelation[],
): CodeGraphSqlQueryStatement {
  const nameList = [...new Set(names)].slice(0, UNRESOLVED_NAME_LIMIT);
  const relationList = [...new Set(relations)];
  const placeholders = (values: readonly string[]) =>
    EffectArray.join(
      EffectArray.map(values, () => '?'),
      ', ',
    );
  const filter = (alias: string) => {
    const dotted = `replace(${alias}.target_name, ':', '.')`;
    return `${alias}.target_id IS NULL
        AND ${alias}.relation IN (${placeholders(relationList)})
        AND substr(${dotted}, length(rtrim(${dotted}, replace(${dotted}, '.', ''))) + 1) IN (${placeholders(nameList)})`;
  };
  return {
    parameters: [
      snapshotId,
      ...relationList,
      ...nameList,
      baseSnapshotId ?? '',
      ...relationList,
      ...nameList,
      snapshotId,
      snapshotId,
    ],
    text: `SELECT EXISTS (
        SELECT 1 FROM edges AS current_edges
        WHERE current_edges.snapshot_id = ? AND ${filter('current_edges')}
      ) OR EXISTS (
        SELECT 1 FROM edges AS base_edges
        WHERE base_edges.snapshot_id = ? AND ${filter('base_edges')}
          AND NOT EXISTS (
            SELECT 1 FROM edges AS overrides
            WHERE overrides.snapshot_id = ? AND overrides.id = base_edges.id
          )
          AND NOT EXISTS (
            SELECT 1 FROM snapshot_edge_deletions AS deletions
            WHERE deletions.snapshot_id = ? AND deletions.edge_id = base_edges.id
          )
      ) AS found`,
  };
}
