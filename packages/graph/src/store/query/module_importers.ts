import {Array as EffectArray, Effect} from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import {configureConnection} from '../session.js';
import {selectBaseSnapshotId} from './core.js';

export interface CodeGraphModuleImporter {
  readonly path: string;
  readonly relation: 'imports' | 'reexports';
}

/**
 * Files outside `excludedPaths` with a resolved import of one of the target files. Rows of the snapshot and of its base
 * are read without overrides, so an importer that the snapshot changed or deleted can be in the result.
 */
export const selectModuleImporters = Effect.fn('codeGraph.selectModuleImporters')(function* (
  snapshotId: string,
  targetPaths: readonly string[],
  excludedPaths: readonly string[],
  relations: readonly CodeGraphModuleImporter['relation'][],
  limit: number,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* configureConnection(sql);
  const snapshots = [snapshotId, (yield* selectBaseSnapshotId(sql, snapshotId)) ?? snapshotId];
  const relationParameters = EffectArray.join(
    EffectArray.map(relations, () => '?'),
    ', ',
  );
  // The fixed join order and indexes read only the edges of the target modules; the planner can scan every edge.
  return yield* sql.unsafe<CodeGraphModuleImporter>(
    `SELECT DISTINCT edge.evidence_path AS path, edge.relation AS relation
      FROM json_each(?) AS requested
      CROSS JOIN symbols AS module INDEXED BY symbols_path
      CROSS JOIN edges AS edge INDEXED BY edges_target_resolved
      WHERE module.snapshot_id IN (?, ?) AND module.path = requested.value AND module.kind = 'module'
        AND edge.snapshot_id IN (?, ?) AND edge.target_id = module.id AND edge.relation IN (${relationParameters})
        AND edge.evidence_path NOT IN (SELECT value FROM json_each(?))
      LIMIT ?`,
    [JSON.stringify(targetPaths), ...snapshots, ...snapshots, ...relations, JSON.stringify(excludedPaths), limit],
  );
});
