import {fcProp} from '@threadnote/testing/fast-check-property';
import {describe, expect, it} from '@effect/vitest';
import * as FC from 'fast-check';
import {codeGraphIndexEnsuresVectors} from '@threadnote/graph/indexer';
import {it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, Layer, Path} from 'effect';
import {TestClock} from 'effect/testing';
import * as EffectString from 'effect/String';
import * as SqlClient from 'effect/sql/SqlClient';
import {codeGraphLayout} from '../../src/layout.js';
import {CodeGraphStore} from '../../src/store.js';
import type {CodeGraphSnapshot, RepositoryIdentity} from '../../src/types.js';
import {
  cancelCodeGraphEmbeddingDemandSql,
  claimCodeGraphEmbeddingDemand,
  clearCodeGraphEmbeddingDemandDeclineSql,
  CODE_GRAPH_VECTORS_DECLINED_REASON,
  CODE_GRAPH_VECTORS_DEFERRED_REASON,
  codeGraphEmbeddingDemandDeclined,
  declineCodeGraphEmbeddingDemandSql,
  readCodeGraphEmbeddingDemandLane,
  requestCodeGraphEmbeddingDemandSql,
} from '../../src/vector/demand.js';
import {citationPlatformLayer} from '../helpers/citation-platform.js';

describe('codeGraphIndexEnsuresVectors', () => {
  it('defaults explicit graph index to ensuring vectors', () => {
    expect(codeGraphIndexEnsuresVectors({})).toBe(true);
    expect(codeGraphIndexEnsuresVectors({ensureVectors: true})).toBe(true);
    expect(codeGraphIndexEnsuresVectors({ensureVectors: false})).toBe(false);
  });

  fcProp(
    it,
    'treats only explicit false as skip-vectors for inspect refresh',
    {
      ensureVectors: FC.option(FC.boolean(), {nil: undefined}),
    },
    ({ensureVectors}) => {
      expect(codeGraphIndexEnsuresVectors({ensureVectors})).toBe(ensureVectors !== false);
    },
    {fastCheck: {numRuns: 100}},
  );
});

const declineDependencies = CodeGraphStore.layer.pipe(Layer.provideMerge(citationPlatformLayer));

effectIt.layer(declineDependencies)(it => {
  it.effect('a declined view gets no embedding demand from promotion until the decline is cleared', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const store = yield* CodeGraphStore;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'graph-declined-vectors-'});
      const identity: RepositoryIdentity = {
        caseMode: 'sensitive',
        checkoutId: EffectString.repeat(64)('d'),
        displayName: 'fixture',
        gitCommonDirectory: path.join(home, '.git'),
        headCommit: EffectString.repeat(40)('b'),
        objectFormat: 'sha1',
        repoRoot: home,
        repositoryId: EffectString.repeat(64)('a'),
        worktreeId: EffectString.repeat(64)('c'),
      };
      const snapshot = (letter: string, second: number): CodeGraphSnapshot => ({
        id: 'cgsn_' + EffectString.repeat(40)(letter),
        repositoryId: identity.repositoryId,
        worktreeId: identity.worktreeId,
        commit: identity.headCommit,
        extractorSet: 'fixture',
        dirty: false,
        fileCount: 0,
        symbolCount: 0,
        edgeCount: 0,
        state: 'ready',
        completedAt: `2026-11-01T00:00:0${second}.000Z`,
      });
      const layout = codeGraphLayout(path, home, identity.checkoutId, identity.worktreeId);
      const lane = {worktreeId: identity.worktreeId};
      const publish = (next: CodeGraphSnapshot) =>
        store
          .activate(layout.databasePath, identity, next, [], [], [], [])
          .pipe(
            Effect.andThen(store.promote(layout.databasePath, identity, next.id, {backgroundEmbeddingDemand: true})),
          );
      const write = <A, E>(program: (sql: SqlClient.SqlClient) => Effect.Effect<A, E>) =>
        store.withSession(
          layout.databasePath,
          Effect.gen(function* () {
            return yield* program(yield* SqlClient.SqlClient);
          }),
        );
      const readLane = write(sql => readCodeGraphEmbeddingDemandLane(sql, lane));

      yield* publish(snapshot('e', 0));
      expect((yield* readLane)?.state).toBe('queued');
      expect(yield* write(sql => declineCodeGraphEmbeddingDemandSql(sql, lane))).toBe(true);

      // Background refresh publishes a new snapshot: the decline follows the view and nothing is queued.
      const refreshed = snapshot('9', 1);
      yield* publish(refreshed);
      const declined = yield* readLane;
      expect(declined).toMatchObject({state: 'cancelled', reason: CODE_GRAPH_VECTORS_DECLINED_REASON});
      expect(declined?.snapshotId).toBe(refreshed.id);
      expect(codeGraphEmbeddingDemandDeclined(declined)).toBe(true);
      // Removing the view keeps the decline, so a restored view keeps it too.
      yield* write(sql => cancelCodeGraphEmbeddingDemandSql(sql, lane));
      expect((yield* readLane)?.reason).toBe(CODE_GRAPH_VECTORS_DECLINED_REASON);
      const claimed = yield* write(sql =>
        claimCodeGraphEmbeddingDemand(sql, {
          ...lane,
          now: 1,
          owner: {token: 'worker', processId: 123, processStartIdentity: 'instance'},
          model: {id: 'test', sha256: EffectString.repeat(64)('f'), dimensions: 2, templateVersion: 1},
        }),
      );
      expect(claimed).toBeUndefined();

      // --wait-vectors clears the decline; the next promotion enqueues demand again.
      expect(yield* write(sql => clearCodeGraphEmbeddingDemandDeclineSql(sql, lane))).toBe(true);
      expect(yield* readLane).toBeUndefined();
      const rebuilt = snapshot('8', 2);
      yield* publish(rebuilt);
      expect(yield* readLane).toMatchObject({state: 'queued', snapshotId: rebuilt.id});

      // An accepted question requests demand for the active snapshot even over a decline.
      yield* write(sql => declineCodeGraphEmbeddingDemandSql(sql, lane));
      expect(yield* write(sql => requestCodeGraphEmbeddingDemandSql(sql, lane))).toBe(true);
      expect(yield* readLane).toMatchObject({state: 'queued', snapshotId: rebuilt.id});

      // A lane cancelled for another reason on the active target is revived and claimable too.
      yield* write(sql =>
        sql.unsafe(`UPDATE embedding_demand SET state='cancelled', reason='superseded' WHERE worktree_id=?`, [
          identity.worktreeId,
        ]),
      );
      expect(yield* write(sql => requestCodeGraphEmbeddingDemandSql(sql, lane))).toBe(true);
      expect(yield* readLane).toMatchObject({state: 'queued', snapshotId: rebuilt.id});
      const revived = yield* write(sql =>
        claimCodeGraphEmbeddingDemand(sql, {
          ...lane,
          now: 1,
          owner: {token: 'worker', processId: 123, processStartIdentity: 'instance'},
          model: {id: 'test', sha256: EffectString.repeat(64)('f'), dimensions: 2, templateVersion: 1},
        }),
      );
      expect(revived?.snapshotId).toBe(rebuilt.id);

      // An automatic decline blocks promotion and claiming exactly like a person decline, and a request revives it.
      yield* write(sql => declineCodeGraphEmbeddingDemandSql(sql, lane, CODE_GRAPH_VECTORS_DEFERRED_REASON));
      const deferredView = snapshot('7', 3);
      yield* publish(deferredView);
      const deferred = yield* readLane;
      expect(deferred).toMatchObject({state: 'cancelled', reason: CODE_GRAPH_VECTORS_DEFERRED_REASON});
      expect(deferred?.snapshotId).toBe(deferredView.id);
      expect(codeGraphEmbeddingDemandDeclined(deferred)).toBe(true);
      yield* write(sql => cancelCodeGraphEmbeddingDemandSql(sql, lane));
      expect((yield* readLane)?.reason).toBe(CODE_GRAPH_VECTORS_DEFERRED_REASON);
      const deferredClaim = yield* write(sql =>
        claimCodeGraphEmbeddingDemand(sql, {
          ...lane,
          now: 1,
          owner: {token: 'worker', processId: 123, processStartIdentity: 'instance'},
          model: {id: 'test', sha256: EffectString.repeat(64)('f'), dimensions: 2, templateVersion: 1},
        }),
      );
      expect(deferredClaim).toBeUndefined();
      expect(yield* write(sql => requestCodeGraphEmbeddingDemandSql(sql, lane))).toBe(true);
      expect(yield* readLane).toMatchObject({state: 'queued', snapshotId: deferredView.id});
    }).pipe(TestClock.withLive),
  );
});
