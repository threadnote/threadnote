import {Array as EffectArray} from 'effect';
import {type CodeGraphProvenance, type CodeGraphRelation} from '../../types.js';
import {type CodeGraphSqlQueryStatement} from '../visualization_sql.js';
import {edgePriorityOrder, effectiveAdjacentEdgesCte} from './core.js';
import {CODE_GRAPH_EDGE_TARGET_SIMPLE_NAME_SQL} from './indexes.js';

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

/**
 * Whether an unresolved edge of one relation names one of the simple names: the last segment of its target name after
 * `.`, `:` or `#`, so that `obj.restore`, `Type::restore` and `this.#restore` match `restore`. Each snapshot is read
 * through the `edges_unresolved_simple_name` index, so the answer is complete for any snapshot size. A base edge counts
 * unless the snapshot overrides or deletes it.
 */
export function codeGraphUnresolvedEdgesToNamesQueryStatement(
  snapshotId: string,
  baseSnapshotId: string | undefined,
  names: readonly string[],
  relations: readonly CodeGraphRelation[],
): CodeGraphSqlQueryStatement {
  const placeholders = (values: readonly string[]) =>
    EffectArray.join(
      EffectArray.map(values, () => '?'),
      ', ',
    );
  // Keep `target_name` unqualified: the predicate must match the index expression.
  const lookup = (alias: string) => `SELECT 1 FROM edges AS ${alias} INDEXED BY edges_unresolved_simple_name
          WHERE snapshot_id = ? AND target_id IS NULL
            AND ${CODE_GRAPH_EDGE_TARGET_SIMPLE_NAME_SQL} IN (${placeholders(names)})
            AND relation IN (${placeholders(relations)})`;
  return {
    parameters: [
      snapshotId,
      ...names,
      ...relations,
      baseSnapshotId ?? '',
      ...names,
      ...relations,
      snapshotId,
      snapshotId,
    ],
    text: `SELECT EXISTS (
        ${lookup('current_edges')}
      ) OR EXISTS (
        ${lookup('base_edges')}
            AND NOT EXISTS (
              SELECT 1 FROM edges AS overrides WHERE overrides.snapshot_id = ? AND overrides.id = base_edges.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM snapshot_edge_deletions AS deletions
              WHERE deletions.snapshot_id = ? AND deletions.edge_id = base_edges.id
            )
      ) AS found`,
  };
}
