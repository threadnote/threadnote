import {cryptoLayer} from '@threadnote/platform/crypto';
import * as BunServices from '@effect/platform-bun/BunServices';
import {describe, expect, it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Layer, Path} from 'effect';
import * as SqlClient from 'effect/sql/SqlClient';
import {SystemInfo} from '@threadnote/platform/system';
import {compactCodeGraphStorage} from '@threadnote/graph/storage';
import {initializeSchema} from '@threadnote/graph/store/schema/initialization';
import {useDatabaseDirect} from '@threadnote/graph/store/session';
import {CODE_GRAPH_SCHEMA_VERSION} from '@threadnote/graph/types';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const CHECKOUT_ID = Effect2.pipe('a', EffectString.repeat(64));
const REPOSITORY_ID = Effect2.pipe('c', EffectString.repeat(64));
const WORKTREE_ID = Effect2.pipe('d', EffectString.repeat(64));
const RETIRED = 'cgsn_retired';
const READY = 'cgsn_ready';
// More than one routine cleanup page (5,000 rows), so a page-sized drain would leave rows behind.
const ROWS = 12_000;

const systemLayer = Layer.effect(
  SystemInfo,
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const directory = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-compact-drain-system-'});
    return SystemInfo.of({
      architecture: 'x64',
      availableDiskBytes: () => Effect.succeed(Number.MAX_SAFE_INTEGER),
      currentDirectory: () => directory,
      environment: () => ({}),
      developmentEntrypoint: '/test/threadnote.ts',
      intendedChildEnvironment: environment => environment,
      executablePath: process.execPath,
      homeDirectory: directory,
      hardwareInfo: Effect.succeed({
        cpuModel: 'test',
        memoryBytes: 1,
        effectiveMemoryBytes: 1,
        operatingSystem: 'test',
      }),
      isProcessRunning: processId => processId === process.pid,
      memoryUsage: () => ({external: 0, heapUsed: 0, rss: 0}),
      processStartIdentity: processId => Effect.succeed(`fixture-${processId}`),
      runtimeVersion: Bun.version,
      pathDelimiter: ':',
      platform: process.platform,
      processId: process.pid,
      processArguments: [],
      readLine: () => () => undefined,
      signalProcess: () => undefined,
      setExitCode: () => undefined,
      setEnvironmentVariable: () => undefined,
      stdinIsTTY: false,
      stdoutIsTTY: false,
      tempDirectory: directory,
      userName: 'fixture',
    });
  }),
);
const platformLayer = Layer.merge(BunServices.layer, cryptoLayer);
const TestLayer = Layer.merge(platformLayer, systemLayer.pipe(Layer.provide(platformLayer)));

describe('explicit code graph compaction', () => {
  effectIt.layer(TestLayer)(it => {
    it.effect('deletes every retired snapshot before it sizes and runs VACUUM', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-compact-drain-'});
        const root = path.join(home, 'indexes', 'code-graph', 'repositories', CHECKOUT_ID);
        yield* fs.makeDirectory(root, {recursive: true});
        const databasePath = path.join(root, `graph-v${CODE_GRAPH_SCHEMA_VERSION}.sqlite`);
        yield* useDatabaseDirect(databasePath, seed);

        const summary = yield* compactCodeGraphStorage(home, CHECKOUT_ID, {
          drainRetired: true,
          dryRun: false,
          force: true,
        });

        expect(summary).toMatchObject({action: 'compacted', retiredRowsDeleted: ROWS + 1});
        // The space check inspects storage after the drain: the freed retired pages are on the freelist.
        const before = 'before' in summary ? summary.before : undefined;
        expect(before?.pageStorage.state === 'available' ? before.pageStorage.freelistPages : 0).toBeGreaterThan(0);
        expect('after' in summary ? summary.after?.walBytes : -1).toBe(0);
        expect(yield* useDatabaseDirect(databasePath, remaining, true)).toEqual({
          readyRows: ROWS,
          retiredRows: 0,
          snapshots: [READY],
        });
      }),
    );
  });
});

const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* initializeSchema(sql);
  yield* sql.unsafe(
    "INSERT INTO repositories (id, display_name, object_format, created_at, last_used_at) VALUES (?, 'fixture', 'sha1', '', '')",
    [REPOSITORY_ID],
  );
  for (const [id, state] of [
    [RETIRED, 'retired'],
    [READY, 'ready'],
  ] as const) {
    yield* sql.unsafe(
      `INSERT INTO snapshots (id, repository_id, worktree_id, commit_id, extractor_set, dirty, state, file_count, symbol_count, edge_count, started_at)
      VALUES (?, ?, ?, 'commit', 'extractor', 0, ?, 0, 0, 0, '')`,
      [id, REPOSITORY_ID, WORKTREE_ID, state],
    );
    yield* sql.unsafe(
      `WITH RECURSIVE rows(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM rows WHERE n < ?)
      INSERT INTO snapshot_file_deletions (snapshot_id, path) SELECT ?, printf('file-%08d', n) FROM rows`,
      [ROWS, id],
    );
  }
});

const remaining = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const count = (snapshotId: string) =>
    sql
      .unsafe<{readonly count: number}>('SELECT COUNT(*) AS count FROM snapshot_file_deletions WHERE snapshot_id = ?', [
        snapshotId,
      ])
      .pipe(Effect.map(rows => rows[0]?.count ?? -1));
  const snapshots = yield* sql.unsafe<{readonly id: string}>('SELECT id FROM snapshots ORDER BY id');
  return {
    readyRows: yield* count(READY),
    retiredRows: yield* count(RETIRED),
    snapshots: EffectArray.map(snapshots, row => row.id),
  };
});
