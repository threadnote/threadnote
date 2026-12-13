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

/**
 * Whether an unresolved edge of one relation names one of the simple names: the last segment of its target name after
 * `.`, `:` or `#`, so that `obj.restore`, `Type::restore` and `this.#restore` match `restore`. Each snapshot reads at
 * most `rowLimit` rows and stops at the first match; `bounded` is 1 when there was no match and a snapshot has more
 * rows than that.
 */
export function codeGraphUnresolvedEdgesToNamesQueryStatement(
  snapshotId: string,
  baseSnapshotId: string | undefined,
  names: readonly string[],
  relations: readonly CodeGraphRelation[],
  rowLimit: number,
): CodeGraphSqlQueryStatement {
  const placeholders = (values: readonly string[]) =>
    EffectArray.join(
      EffectArray.map(values, () => '?'),
      ', ',
    );
  const segments = "replace(replace(scanned.target_name, ':', '.'), '#', '.')";
  const predicate = `scanned.target_id IS NULL
          AND scanned.relation IN (${placeholders(relations)})
          AND substr(${segments}, length(rtrim(${segments}, replace(${segments}, '.', ''))) + 1) IN (${placeholders(names)})`;
  const scan = (snapshotAlias: string) => `SELECT id, target_id, relation, target_name
          FROM edges AS ${snapshotAlias} WHERE ${snapshotAlias}.snapshot_id = ? LIMIT ?`;
  const base = baseSnapshotId ?? '';
  return {
    parameters: [
      snapshotId,
      rowLimit,
      base,
      rowLimit,
      snapshotId,
      rowLimit,
      ...relations,
      ...names,
      base,
      rowLimit,
      ...relations,
      ...names,
      snapshotId,
      snapshotId,
    ],
    text: `SELECT found, CASE WHEN found THEN 0 ELSE (
        EXISTS (SELECT 1 FROM edges WHERE snapshot_id = ? LIMIT 1 OFFSET ?)
        OR EXISTS (SELECT 1 FROM edges WHERE snapshot_id = ? LIMIT 1 OFFSET ?)
      ) END AS bounded
      FROM (
        SELECT EXISTS (
          SELECT 1 FROM (${scan('current_edges')}) AS scanned
          WHERE ${predicate}
        ) OR EXISTS (
          SELECT 1 FROM (${scan('base_edges')}) AS scanned
          WHERE ${predicate}
            AND NOT EXISTS (
              SELECT 1 FROM edges AS overrides WHERE overrides.snapshot_id = ? AND overrides.id = scanned.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM snapshot_edge_deletions AS deletions
              WHERE deletions.snapshot_id = ? AND deletions.edge_id = scanned.id
            )
        ) AS found
      )`,
  };
}
