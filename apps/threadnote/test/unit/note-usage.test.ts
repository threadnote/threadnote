import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Console, Effect, FileSystem, Path, Stdio, Stream} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {formatMemoryDocument, type MemoryMetadata} from '@threadnote/memory/document';
import {fromPromiseInterruptible} from '@threadnote/platform/errors';
import {runCodeBriefEditHook} from '../../src/context_brief/edit_hook.js';
import {EffectMcpServerAdapter} from '../../src/effect/ai/mcp.js';
import {CliOutput} from '../../src/effect/cli/output.js';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {registerContextBriefTool} from '../../src/mcp/server/code_graph.js';
import {registerReadTool} from '../../src/mcp/server/recall.js';
import {runRead} from '../../src/memory/commands.js';
import {NOTE_USAGE_DIRECTORY, type NoteUse, recordNoteUse, runContextUnused} from '../../src/memory/note_usage.js';
import {makeLocalDirectoryObjectStore} from '../../src/team_memory_server/object_store.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {makeNoteSaveFixture} from '../helpers/note-save-fixture.js';
import {makeBareShareRemote} from '../helpers/team-memory-server.js';
import {makeControlledGit, SEED, SHARE, startWriter} from '../helpers/team-memory-writer.js';

const DAY = 24 * 60 * 60 * 1_000;
const ROOT = 'threadnote://user/tester/memories';

/** What a command prints. */
const printed = <E, R>(effect: Effect.Effect<void, E, R>) =>
  Effect.gen(function* () {
    const lines: string[] = [];
    const output = yield* CliOutput;
    yield* effect.pipe(
      Effect.provideService(CliOutput, {
        ...output,
        writeFinal: text => Effect.sync(() => void lines.push(text)),
      }),
    );
    return EffectArray.join(lines, '\n');
  });

describe('the record of note use', () => {
  effectIt.effect('the command lists the old notes that nobody used, when the record covers 90 days', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-note-usage-'});
      const config = {
        account: 'local',
        agentContextHome: home,
        agentId: 'test',
        manifestPath: 'none',
        user: 'tester',
      };
      const directory = path.join(home, NOTE_USAGE_DIRECTORY);
      const write = Effect.fn(function* (topic: string, metadata: Partial<MemoryMetadata> = {}, folder = '') {
        const relative = `${folder}durable/projects/p/${topic}.md`;
        const file = path.join(home, 'data/local/user/tester/memories', relative);
        yield* fs.makeDirectory(path.dirname(file), {recursive: true});
        yield* fs.writeFileString(
          file,
          formatMemoryDocument(
            'MEMORY',
            {
              kind: 'durable',
              memoryId: `tn_${EffectString.replaceAll('\n', '-')(topic)}`,
              project: 'p',
              sourceAgentClient: 'test',
              status: 'active',
              timestamp: '2026-01-10T10:00:00.000Z',
              topic,
              ...metadata,
            },
            `The rule of ${topic}.`,
          ),
        );
        return `${ROOT}/${relative}`;
      });
      const use = (kind: NoteUse, topic: string) =>
        recordNoteUse(home, kind, [{metadata: {kind: 'durable', memoryId: `tn_${topic}`}}]);
      const list = printed(runContextUnused(config, {deleteRecord: false, project: 'p'}));

      yield* TestClock.setTime(Date.parse('2026-06-01T12:00:00.000Z'));
      expect(yield* list).toContain('is empty');
      const unused = yield* write('unused');
      const shared = yield* write('shared', {}, 'shared/team/');
      const usedBefore = yield* write('used-before');
      const others = yield* Effect.all([
        write('read'),
        write('brief'),
        write('hook'),
        write('failed', {outcome: {attempted: 'A retry', result: 'failed'}}),
        write('young', {timestamp: '2026-08-01T10:00:00.000Z'}),
      ]);
      const unknown = yield* write('unknown', {memoryId: undefined});
      yield* write('line\nbreak', {topic: 'line-break'}, 'shared/team/');
      yield* use('read', 'used-before');

      yield* TestClock.adjust(10 * DAY);
      const early = yield* list;
      expect(early).toContain('started on 2026-06-01');
      expect(early).toContain('useful from 2026-08-30');
      expect(early).not.toContain('threadnote://');
      yield* TestClock.adjust(50 * DAY);
      yield* use('read', 'read');
      yield* use('brief', 'brief');
      yield* use('hook', 'hook');

      yield* TestClock.adjust(31 * DAY);
      const before = yield* fs.readDirectory(directory);
      const text = yield* list;
      expect(text).toContain('in the last 90 days: 3.');
      expect(text).toContain(`threadnote archive ${unused}`);
      expect(text).toContain(`threadnote archive ${usedBefore}`);
      expect(text).toContain('last use 2026-06-01');
      expect(text).toContain(shared);
      expect(text).not.toContain(`threadnote archive ${shared}`);
      expect(text).toContain('Other people can still use it');
      for (const uri of [...others, unknown]) expect(text).not.toContain(uri);
      expect(text).toContain('unusual address: 2');
      expect(text).toContain('team memory server');
      expect(yield* fs.readDirectory(directory)).toEqual(before);

      // Entries end after 180 days. The start day stays.
      yield* TestClock.adjust(90 * DAY);
      yield* use('read', 'read');
      expect((yield* fs.readDirectory(directory)).sort()).toEqual([
        'start.2026-06-01',
        'tn_brief.brief.2026-07-31',
        'tn_hook.hook.2026-07-31',
        'tn_read.read.2026-07-31',
        'tn_read.read.2026-11-29',
      ]);

      yield* printed(runContextUnused(config, {deleteRecord: true}));
      expect(yield* fs.exists(directory)).toBe(false);
      yield* use('read', 'read');
      expect(yield* list).toContain('started on 2026-11-29');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'the hook, the brief and the two reads add one entry each, and a record that fails changes no output',
    () =>
      TestClock.withLive(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const {config, home, repo, save} = yield* makeNoteSaveFixture('threadnote-note-usage-surfaces-');
          const {uri} = yield* save({
            text: 'Applies to: a retry\nInvariant: retry three times',
            topic: 'retry',
          });
          const directory = path.join(home, NOTE_USAGE_DIRECTORY);
          const server = new EffectMcpServerAdapter('test', '1.0.0', '');
          registerReadTool(server, config, 'read_context', 'Read.');
          registerContextBriefTool(server, config);
          const hook = Effect.gen(function* () {
            const lines: unknown[] = [];
            const console = yield* Console.Console;
            const stdio = yield* Stdio.Stdio;
            const payload = {
              cwd: repo,
              tool_input: {file_path: path.join(repo, 'src/retry.ts')},
              tool_name: 'Edit',
            };
            yield* runCodeBriefEditHook(config).pipe(
              Effect.provideService(Console.Console, {
                ...console,
                log: (...args) => lines.push(args[0]),
              }),
              Effect.provideService(Stdio.Stdio, {
                ...stdio,
                stdin: Stream.make(new TextEncoder().encode(JSON.stringify(payload))),
              }),
            );
            return EffectArray.join(EffectArray.map(lines, String), '\n');
          });
          const outputs = {
            brief: Effect.map(
              server.invokeTool('context_brief', {
                callerCwd: repo,
                codeRefs: ['src/retry.ts'],
                task: 'retry three times',
              }),
              ({content}) => JSON.stringify(content),
            ),
            hook,
            read: Effect.map(server.invokeTool('read_context', {uri}), ({content}) => JSON.stringify(content)),
            readCommand: printed(runRead(config, uri, {})),
          };
          const kindOf = {
            brief: 'brief',
            hook: 'hook',
            read: 'read',
            readCommand: 'read',
          } as const;
          for (const name of ['brief', 'hook', 'read', 'readCommand'] as const) {
            yield* fs.remove(directory, {force: true, recursive: true});
            const output = yield* outputs[name];
            expect(output).toContain('retry three times');
            const names = (yield* fs.readDirectory(directory)).sort();
            expect(names, name).toEqual([
              expect.stringMatching(/^start\.\d{4}-\d{2}-\d{2}$/u),
              expect.stringMatching(new RegExp(`^tn_[\\w-]+\\.${kindOf[name]}\\.\\d{4}-\\d{2}-\\d{2}$`, 'u')),
            ]);
            for (const entry of names) expect(yield* fs.readFileString(path.join(directory, entry))).toBe('');

            yield* fs.remove(directory, {recursive: true});
            yield* fs.makeDirectory(directory, {mode: 0o500});
            expect(yield* outputs[name], name).toBe(output);
            yield* fs.remove(directory, {recursive: true});
            yield* fs.writeFileString(directory, 'damaged');
            expect(yield* outputs[name], name).toBe(output);
          }
          const failure = yield* Effect.flip(printed(runContextUnused(config, {deleteRecord: false, project: 'x'})));
          expect(String(failure)).toContain('--delete-record');
          yield* printed(runContextUnused(config, {deleteRecord: true}));
          expect(yield* fs.exists(directory)).toBe(false);
        }),
      ).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('two processes that write at the same time lose no entry', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-note-usage-writers-'});
      // The two writers share half of the notes.
      const source = (first: number) => `
        import {Effect} from 'effect';
        import {layer} from '@effect/platform-bun/BunServices';
        import {recordNoteUse} from '../../src/memory/note_usage.ts';
        const notes = Array.from({length: 100}, (_, index) => ({metadata: {kind: 'durable', memoryId: 'tn_' + (index + ${first})}}));
        await Effect.runPromise(Effect.forEach(notes, note => recordNoteUse(${JSON.stringify(home)}, 'read', [note])).pipe(Effect.provide(layer)));
      `;
      const exits = yield* Effect.forEach(
        [0, 50],
        first =>
          Effect.acquireUseRelease(
            Effect.sync(() =>
              Bun.spawn([process.execPath, '--eval', source(first)], {
                cwd: Bun.fileURLToPath(new URL('.', import.meta.url)),
                stderr: 'inherit',
                stdin: 'ignore',
                stdout: 'ignore',
              }),
            ),
            child => fromPromiseInterruptible(() => child.exited, String),
            child => Effect.sync(() => child.kill()),
          ),
        {concurrency: 2},
      );
      expect(exits).toEqual([0, 0]);
      const names = yield* fs.readDirectory(`${home}/${NOTE_USAGE_DIRECTORY}`);
      const ids = EffectArray.map(EffectArray.filter(names, EffectString.startsWith('tn_')), name =>
        EffectString.split('.')(name).at(0),
      );
      expect(new Set(ids)).toEqual(new Set(EffectArray.makeBy(150, index => `tn_${index}`)));
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('the team memory server records no use', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-note-usage-server-'}));
      const objectStore = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
      const remote = yield* makeBareShareRemote(root, SHARE, SEED);
      const {runner} = yield* makeControlledGit;
      const {home, read, remember} = yield* startWriter(root, 'writer', remote, objectStore, runner);
      const saved = yield* remember('durable', 'retry', 'Retry three times.');
      expect(yield* read(String(saved.memoryUri))).toContain('Retry three times.');
      expect(yield* fs.readDirectory(home)).not.toContain(NOTE_USAGE_DIRECTORY);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );
});
