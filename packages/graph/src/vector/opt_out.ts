import {Effect, FileSystem, Option} from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import type {CodeGraphLayout} from '../layout.js';
import {withCodeGraphDatabaseWriteLock} from '../maintenance/gate.js';
import {CodeGraphEmbeddingWorkerProcess} from '../runtime_ports.js';
import {CodeGraphStore} from '../store.js';
import {
  clearCodeGraphEmbeddingDemandDeclineSql,
  declineCodeGraphEmbeddingDemandSql,
  requestCodeGraphEmbeddingDemandSql,
} from './demand.js';

/**
 * The per-view symbol vector choice, stored in the view's existing embedding demand lane:
 * - `decline` records the skip, so promotions and background refresh enqueue no embedding demand;
 * - `clear` removes a declined record before an explicit vector build;
 * - `request` enqueues embedding demand for the active snapshot and wakes the background worker.
 */
export type CodeGraphVectorChoice = 'decline' | 'clear' | 'request';

/**
 * Applies one symbol vector choice to an existing graph database. Returns false when there is no database, store, or
 * active view to record it on; the caller then reports the choice as not persisted instead of failing.
 */
export const applyCodeGraphVectorChoice = Effect.fn('codeGraph.applyVectorChoice')(function* (input: {
  readonly threadnoteHome: string;
  readonly layout: Pick<CodeGraphLayout, 'checkoutId' | 'databasePath' | 'scopeId' | 'worktreeId'>;
  readonly choice: CodeGraphVectorChoice;
}) {
  const store = yield* Effect.serviceOption(CodeGraphStore);
  const fs = yield* FileSystem.FileSystem;
  if (Option.isNone(store) || !(yield* fs.exists(input.layout.databasePath))) return false;
  const lane = {
    worktreeId: input.layout.worktreeId,
    ...(input.layout.scopeId === undefined ? {} : {scopeId: input.layout.scopeId}),
  };
  const applied = yield* withCodeGraphDatabaseWriteLock(
    input.threadnoteHome,
    input.layout.checkoutId,
    store.value.withSession(
      input.layout.databasePath,
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        return yield* sql.withTransaction(
          input.choice === 'decline'
            ? declineCodeGraphEmbeddingDemandSql(sql, lane)
            : input.choice === 'clear'
              ? clearCodeGraphEmbeddingDemandDeclineSql(sql, lane)
              : requestCodeGraphEmbeddingDemandSql(sql, lane),
        );
      }),
      {existingOnly: true, writerGateHeld: true},
    ),
  );
  if (applied && input.choice === 'request') {
    const worker = yield* Effect.serviceOption(CodeGraphEmbeddingWorkerProcess);
    if (Option.isSome(worker)) yield* worker.value.wake(input.threadnoteHome).pipe(Effect.ignoreCause);
  }
  return applied;
});
