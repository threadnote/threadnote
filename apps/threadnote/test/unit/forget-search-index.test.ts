import {expect, it} from '@effect/vitest';
import {Database} from 'bun:sqlite';
import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import {TestClock} from 'effect/testing';
import {formatMemoryDocument} from '@threadnote/memory/document';
import {loadRecallIndexData, recallIndexDatabaseFilename} from '@threadnote/recall/index';
import {ResourceStore} from '@threadnote/store/resource-store';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {runNativeRemoveTool} from '@threadnote/threadnote/mcp/server/memory';
import {runForget} from '@threadnote/threadnote/memory/index';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {provideTestLayer} from '../helpers/effect-layer.js';

const SECRET_WORD = 'quagmirezebra';
const MEMORIES = 'threadnote://user/tester/memories';
const ACTIVE = `${MEMORIES}/durable/projects/demo/private-note.md`;
const ARCHIVED = `${MEMORIES}/durable/archived/demo/old-private-note.md`;

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-forget-index-'});
  const config: RuntimeConfig = {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    manifestPath: path.join(home, 'seed-manifest.yaml'),
    user: 'tester',
  };
  const store = yield* ResourceStore;
  for (const [uri, status] of [
    [ACTIVE, 'active'],
    [ARCHIVED, 'archived'],
  ] as const)
    yield* store.write(
      {account: 'local', home, user: 'tester'},
      uri,
      formatMemoryDocument(
        'MEMORY',
        {
          kind: 'durable',
          project: 'demo',
          sourceAgentClient: 'codex',
          status,
          timestamp: '2026-01-01T00:00:00.000Z',
          topic: status,
        },
        `The ${SECRET_WORD} plan.`,
      ),
      {mode: 'create'},
    );
  yield* loadRecallIndexData(config, {includeInactive: false});
  yield* loadRecallIndexData(config, {includeInactive: true});
  const database = (includeInactive: boolean) =>
    path.join(home, 'indexes', 'lexical', recallIndexDatabaseFilename(includeInactive));
  /** Read the stored rows directly, because a recall could repair the index first. */
  const indexed = (includeInactive: boolean) =>
    Effect.acquireUseRelease(
      Effect.sync(() => new Database(database(includeInactive))),
      db =>
        Effect.sync(() => ({
          documents: db.query<{uri: string}, []>('SELECT uri FROM documents').all(),
          words: db.query<{term: string}, [string]>('SELECT term FROM postings WHERE term = ?').all(SECRET_WORD),
        })),
      db => Effect.sync(() => db.close()),
    );
  return {config, database, fs, indexed};
});

for (const surface of ['cli', 'mcp'] as const)
  it.effect(`${surface} forget removes the words from both search indexes in the same call`, () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const forget = (uri: string) =>
        surface === 'cli' ? runForget(f.config, uri, {}) : runNativeRemoveTool(f.config, uri, false);
      expect((yield* f.indexed(false)).words).not.toEqual([]);
      expect((yield* f.indexed(true)).words).not.toEqual([]);
      yield* forget(ACTIVE);
      expect(yield* f.indexed(false)).toEqual({documents: [], words: []});
      expect((yield* f.indexed(true)).documents).toEqual([{uri: ARCHIVED}]);
      yield* forget(ARCHIVED);
      expect(yield* f.indexed(true)).toEqual({documents: [], words: []});
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

it.effect('forget says that the index still has the words when it cannot refresh it', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    yield* f.fs.writeFileString(f.database(false), 'not a database');
    const observed = yield* captureConsole(runForget(f.config, ACTIVE, {}));
    expect(observed.output).toContain('still in the local search index');
    expect(observed.output).toContain('threadnote index rebuild');
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);

it.effect('forget queues a refresh when it cannot refresh the index of archived memories', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    // A database of a newer schema is not damaged, so no recovery replaces it.
    const db = new Database(f.database(true));
    db.run("UPDATE metadata SET value = '999' WHERE key = 'schema_version'");
    db.close();
    const observed = yield* captureConsole(runForget(f.config, ARCHIVED, {}));
    expect(observed.output).toContain('index of archived memories');
    expect(observed.output).not.toContain('index rebuild');
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);

it.effect('both forget surfaces refuse a folder of all notes, and one project folder stays allowed', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const store = yield* ResourceStore;
    const location = {account: 'local', home: f.config.agentContextHome, user: 'tester'};
    for (const uri of [
      'threadnote://user/tester',
      MEMORIES,
      `${MEMORIES}/durable`,
      `${MEMORIES}/durable/projects`,
      `${MEMORIES}/handoffs/active`,
      `${MEMORIES}/preferences/archived`,
    ] as const) {
      expect(yield* runNativeRemoveTool(f.config, uri, true)).toMatchObject({isError: true});
      expect(yield* runForget(f.config, uri, {recursive: true}).pipe(Effect.exit)).toMatchObject({_tag: 'Failure'});
      yield* store.read(location, ACTIVE);
      yield* store.read(location, ARCHIVED);
    }
    // A person can remove what is left of a team with the CLI, as docs/share.md says. An agent cannot.
    const [team, noteLike] = [`${MEMORIES}/shared/platform`, `${MEMORIES}/shared/notes.md`];
    const folders = ['durable', 'durable/projects', 'agent-artifacts/packs'];
    for (const uri of [team, noteLike, ...EffectArray.map(folders, folder => `${team}/${folder}`)]) {
      for (const root of [team, noteLike])
        for (const file of ['durable/projects/demo/note.md', 'agent-artifacts/packs/demo/note.md'])
          yield* store.write(location, `${root}/${file}`, 'Text', {mode: 'upsert'});
      expect(yield* runNativeRemoveTool(f.config, uri, true)).toMatchObject({isError: true});
      yield* runForget(f.config, uri, {recursive: true});
    }
    expect(yield* runNativeRemoveTool(f.config, `${MEMORIES}/durable/projects/demo`, true)).toMatchObject({
      isError: false,
    });
    expect(yield* store.read(location, ACTIVE).pipe(Effect.exit)).toMatchObject({_tag: 'Failure'});
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);

for (const surface of ['cli', 'mcp'] as const)
  it.effect(`${surface} forget deletes a folder only with its flag, and counts the notes`, () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const store = yield* ResourceStore;
      const location = {account: 'local', home: f.config.agentContextHome, user: 'tester'};
      const folder = `${MEMORIES}/durable/projects/demo`;
      yield* store.write(location, `${folder}/deep/second.md`, 'Text', {mode: 'create'});
      yield* store.write(location, `${folder}/deep/second.summary.md`, 'Text', {mode: 'create'});
      yield* store.write(location, `${folder}/record.md`, 'Text', {mode: 'create', workflowRecord: true});
      const forget = (recursive: boolean) =>
        surface === 'cli'
          ? runForget(f.config, folder, {recursive}).pipe(
              Effect.match({onFailure: String, onSuccess: contents => `Removed ${contents}`}),
            )
          : runNativeRemoveTool(f.config, folder, recursive).pipe(Effect.map(result => JSON.stringify(result)));
      const refused = yield* forget(false);
      expect(refused).toContain('2 notes, 1 other file and 1 workflow record');
      expect(refused).toContain(
        surface === 'cli' ? `threadnote forget ${folder} --recursive` : 'forget again with recursive: true',
      );
      expect(yield* store.list(location, folder, {recursive: true})).toHaveLength(4);
      const removed = yield* forget(true);
      expect(removed).toContain('Removed');
      expect(removed).toContain('2 notes, 1 other file and 1 workflow record');
      expect(yield* store.stat(location, folder).pipe(Effect.exit)).toMatchObject({_tag: 'Failure'});
      yield* store.read(location, ARCHIVED);
      expect((yield* f.indexed(false)).words).toEqual([]);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

for (const obstacle of ['symbolic link', 'invalid name'] as const)
  it.effect(`forget deletes a folder that the store cannot list: ${obstacle}`, () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const path = yield* Path.Path;
      const store = yield* ResourceStore;
      const location = {account: 'local', home: f.config.agentContextHome, user: 'tester'};
      const folder = `${MEMORIES}/durable/projects/demo`;
      const memories = path.join(f.config.agentContextHome, 'data', 'local', 'user', 'tester', 'memories');
      const directory = path.join(memories, 'durable', 'projects', 'demo');
      yield* obstacle === 'symbolic link'
        ? f.fs.symlink(path.join(directory, 'private-note.md'), path.join(directory, 'link.md'))
        : f.fs.writeFileString(path.join(directory, 'con.md'), 'Text');
      expect(String(yield* runForget(f.config, folder, {}).pipe(Effect.flip))).toContain('--recursive');
      yield* store.read(location, ACTIVE);
      expect(yield* runForget(f.config, folder, {recursive: true})).toContain('could not be counted');
      expect(yield* store.stat(location, folder).pipe(Effect.exit)).toMatchObject({_tag: 'Failure'});
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

it.effect('forget of a shared memory says that the team still has it', () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const path = yield* Path.Path;
    const teams = (access: string) =>
      f.fs.writeFileString(
        path.join(f.config.agentContextHome, 'share', 'teams.json'),
        JSON.stringify({teams: {web: {access, remote: 'git@example.com:web.git', worktree: 'web'}}, version: 1}),
      );
    const store = yield* ResourceStore;
    const shared = `${MEMORIES}/shared/web/durable/projects/demo/note.md`;
    const add = store.write({account: 'local', home: f.config.agentContextHome, user: 'tester'}, shared, 'Text', {
      mode: 'create',
    });
    yield* f.fs.makeDirectory(path.join(f.config.agentContextHome, 'share'));
    yield* teams('read-write');
    yield* add;
    expect((yield* captureConsole(runForget(f.config, shared, {}))).output).toContain('threadnote share unpublish');
    yield* add;
    expect(JSON.stringify(yield* runNativeRemoveTool(f.config, shared, false))).toContain('on this computer only');
    yield* teams('read-only');
    yield* add;
    const readOnly = (yield* captureConsole(runForget(f.config, shared, {}))).output;
    expect(readOnly).toContain('on this computer only');
    expect(readOnly).not.toContain('unpublish');
    // A damaged registry gives no notice, and the memory is removed.
    yield* f.fs.writeFileString(path.join(f.config.agentContextHome, 'share', 'teams.json'), 'not JSON');
    yield* add;
    yield* runForget(f.config, shared, {});
    expect(
      (yield* store
        .stat({account: 'local', home: f.config.agentContextHome, user: 'tester'}, shared)
        .pipe(Effect.result))._tag,
    ).toBe('Failure');
    expect((yield* captureConsole(runForget(f.config, ACTIVE, {}))).output).not.toContain('on this computer only');
  }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
);
