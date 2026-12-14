import * as SqliteClient from '@effect/sql-sqlite-bun/SqliteClient';
import {describe, expect, it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, Layer} from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import {CODE_GRAPH_QUERY_INDEX_DEFINITIONS} from '@threadnote/graph/store/query/indexes';
import {codeGraphUnresolvedEdgesToNamesQueryStatement} from '../../src/store/query/traversal.js';
import {selectHasUnresolvedEdgeToNames} from '../../src/store/query/unresolved_edges.js';

const databaseLayer = SqliteClient.layer({filename: ':memory:'});
function withDatabase<A, E>(program: Effect.Effect<A, E, SqlClient.SqlClient>) {
  return Effect.gen(function* () {
    const context = yield* Layer.build(databaseLayer);
    return yield* program.pipe(Effect.provideContext(context));
  });
}

const seedDatabase = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.unsafe(`CREATE TABLE snapshots (id TEXT PRIMARY KEY, state TEXT, base_snapshot_id TEXT)`);
  yield* sql.unsafe(`INSERT INTO snapshots VALUES ('base', 'ready', NULL), ('overlay', 'ready', 'base')`);
  yield* sql.unsafe(`CREATE TABLE edges (
    snapshot_id TEXT NOT NULL, id TEXT NOT NULL, relation TEXT NOT NULL, target_id TEXT,
    target_name TEXT NOT NULL, PRIMARY KEY (snapshot_id, id)
  ) WITHOUT ROWID`);
  yield* sql.unsafe(`CREATE TABLE snapshot_edge_deletions (
    snapshot_id TEXT NOT NULL, edge_id TEXT NOT NULL, PRIMARY KEY (snapshot_id, edge_id)
  ) WITHOUT ROWID`);
  const index = EffectArray.findFirst(
    CODE_GRAPH_QUERY_INDEX_DEFINITIONS,
    definition => definition.name === 'edges_unresolved_simple_name',
  );
  if (index._tag === 'None') return yield* Effect.die('The unresolved simple-name index is not defined.');
  yield* sql.unsafe(index.value.createSql);
});

const insertEdge = Effect.fn('test.insertEdge')(function* (
  snapshot: string,
  id: string,
  targetName: string,
  targetId: string | null = null,
  relation = 'calls',
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO edges VALUES (${snapshot}, ${id}, ${relation}, ${targetId}, ${targetName})`;
});

const has = (snapshot: string, names: readonly string[]) =>
  selectHasUnresolvedEdgeToNames(snapshot, names, ['calls', 'constructs']);

describe('unresolved edge lookup by simple name', () => {
  effectIt.effect('matches the last target-name segment of unresolved calls in the snapshot and its base', () =>
    Effect.gen(function* () {
      yield* seedDatabase;
      yield* insertEdge('base', 'member', 'receiver.restore');
      yield* insertEdge('base', 'scoped', 'Type::rebuild');
      yield* insertEdge('base', 'private', 'this.#drain');
      yield* insertEdge('base', 'resolved', 'resolvedName', 'target');
      yield* insertEdge('base', 'reference', 'referencedName', null, 'references');
      yield* insertEdge('overlay', 'own', 'Factory.create', null, 'constructs');

      for (const name of ['restore', 'rebuild', 'drain', 'create']) expect(yield* has('overlay', [name])).toBe(true);
      expect(yield* has('base', ['create'])).toBe(false);
      for (const name of ['receiver', 'resolvedName', 'referencedName', 'absent'])
        expect(yield* has('overlay', [name])).toBe(false);
      expect(yield* has('overlay', [])).toBe(false);
    }).pipe(withDatabase),
  );

  effectIt.effect('ignores base edges that the snapshot overrides or deletes', () =>
    Effect.gen(function* () {
      yield* seedDatabase;
      yield* insertEdge('base', 'overridden', 'receiver.restore');
      yield* insertEdge('overlay', 'overridden', 'session.restore', 'target');
      yield* insertEdge('base', 'deleted', 'receiver.drain');
      const sql = yield* SqlClient.SqlClient;
      yield* sql`INSERT INTO snapshot_edge_deletions VALUES ('overlay', 'deleted')`;

      expect(yield* has('base', ['restore', 'drain'])).toBe(true);
      expect(yield* has('overlay', ['restore', 'drain'])).toBe(false);
    }).pipe(withDatabase),
  );

  effectIt.effect('reads every name through the simple-name index', () =>
    Effect.gen(function* () {
      yield* seedDatabase;
      const sql = yield* SqlClient.SqlClient;
      const names = EffectArray.makeBy(600, index => `absent${index}`);
      yield* insertEdge('base', 'last', `receiver.${names[599]}`);
      expect(yield* has('overlay', names)).toBe(true);

      const statement = codeGraphUnresolvedEdgesToNamesQueryStatement('overlay', 'base', ['restore'], ['calls']);
      const plan = yield* sql.unsafe<{readonly detail: string}>(
        `EXPLAIN QUERY PLAN ${statement.text}`,
        statement.parameters,
      );
      const lookups = EffectArray.filter(plan, row => /\b(?:current|base)_edges\b/u.test(row.detail));
      expect(EffectArray.map(lookups, row => row.detail)).toEqual([
        expect.stringContaining('USING INDEX edges_unresolved_simple_name (snapshot_id=? AND <expr>=? AND relation=?)'),
        expect.stringContaining('USING INDEX edges_unresolved_simple_name (snapshot_id=? AND <expr>=? AND relation=?)'),
      ]);
    }).pipe(withDatabase),
  );
});
