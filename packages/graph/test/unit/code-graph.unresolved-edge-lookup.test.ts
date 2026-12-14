import * as SqliteClient from '@effect/sql-sqlite-bun/SqliteClient';
import {describe, expect, it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, Layer} from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import {CODE_GRAPH_QUERY_INDEX_DEFINITIONS} from '@threadnote/graph/store/query/indexes';
import {codeGraphUnresolvedEdgesToNamesQueryStatement} from '../../src/store/query/traversal.js';
import {selectUnresolvedEdgeToNames} from '../../src/store/query/unresolved_edges.js';

const databaseLayer = SqliteClient.layer({filename: ':memory:'});
function withDatabase<A, E>(program: Effect.Effect<A, E, SqlClient.SqlClient>) {
  return Effect.gen(function* () {
    const context = yield* Layer.build(databaseLayer);
    return yield* program.pipe(Effect.provideContext(context));
  });
}

const seedTables = Effect.gen(function* () {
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
});

const seedDatabase = Effect.gen(function* () {
  yield* seedTables;
  const sql = yield* SqlClient.SqlClient;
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

const lookup = (snapshot: string, names: readonly string[]) =>
  selectUnresolvedEdgeToNames(snapshot, names, ['calls', 'constructs']);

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

      for (const name of ['restore', 'rebuild', 'drain', 'create'])
        expect(yield* lookup('overlay', [name])).toBe('found');
      expect(yield* lookup('base', ['create'])).toBe('absent');
      for (const name of ['receiver', 'resolvedName', 'referencedName', 'absent'])
        expect(yield* lookup('overlay', [name])).toBe('absent');
      expect(yield* lookup('overlay', [])).toBe('absent');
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

      expect(yield* lookup('base', ['restore', 'drain'])).toBe('found');
      expect(yield* lookup('overlay', ['restore', 'drain'])).toBe('absent');
    }).pipe(withDatabase),
  );

  effectIt.effect('reports a pending index without reading edges when the database lacks it', () =>
    Effect.gen(function* () {
      yield* seedTables;
      yield* insertEdge('base', 'member', 'receiver.restore');
      expect(yield* lookup('overlay', ['restore'])).toBe('index-pending');
    }).pipe(withDatabase),
  );

  effectIt.effect('reads both snapshots through the simple-name index', () =>
    Effect.gen(function* () {
      yield* seedDatabase;
      const sql = yield* SqlClient.SqlClient;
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
