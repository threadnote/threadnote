import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Deferred, Effect, Fiber, FileSystem, Path} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {EffectMcpServerAdapter} from '../../src/effect/ai/mcp.js';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {registerReadTool} from '../../src/mcp/server/recall.js';
import {NOTE_USAGE_DIRECTORY} from '../../src/memory/note_usage.js';
import {RELATED_NOTES_MAXIMUM, withRelatedNotesReceipt} from '../../src/memory/related_notes.js';
import {makeLocalDirectoryObjectStore} from '../../src/team_memory_server/object_store.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {makeNoteSaveFixture, noteWriter} from '../helpers/note-save-fixture.js';
import {makeBareShareRemote} from '../helpers/team-memory-server.js';
import {makeControlledGit, PROJECT, SEED, SHARE, startWriter, USER} from '../helpers/team-memory-writer.js';

const HINT = 'the same file or topic';
const ROOT = 'threadnote://user/tester/memories';

/** A home with note files, and the answer of a save for one of them. */
const makeStoredNotes = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-related-notes-'});
  const config = {account: 'local', agentContextHome: home, agentId: 'test', manifestPath: 'none', user: 'tester'};
  const saved = (memoryUri: string) => ({content: [], structuredContent: {memoryUri}});
  const answer = (memoryUri: string, scopes?: readonly string[]) =>
    Effect.map(withRelatedNotesReceipt(config, saved(memoryUri), scopes), ({content, structuredContent}) => ({
      related: structuredContent?.relatedNotes,
      text: EffectArray.join(
        EffectArray.flatMap(content, part => (part.type === 'text' ? [part.text] : [])),
        '\n',
      ),
    }));
  return {answer, config, saved, write: noteWriter(home, 'p')};
});

describe('the related notes in the answer of a save', () => {
  effectIt.effect('a save names the notes on the same file or topic, until a relation closes them', () =>
    Effect.gen(function* () {
      const {config, home, save} = yield* makeNoteSaveFixture('threadnote-related-notes-save-');
      const hints = ({texts}: {readonly texts: readonly string[]}) =>
        EffectArray.filter(texts, EffectString.includes(HINT));
      const text = 'Applies to: a retry\nInvariant: retry three times';
      const old = yield* save({text, topic: 'old'});
      const elsewhere = yield* save({codeRefs: ['src/other.ts'], text, topic: 'elsewhere'});
      const handoff = yield* save({codeRefs: [], kind: 'handoff', text: 'task: retry', topic: 'new'});
      for (const first of [old, elsewhere, handoff]) expect(first).toMatchObject({failed: false});
      expect([...hints(old), ...hints(elsewhere), ...hints(handoff)]).toEqual([]);
      // The same file comes before the same topic, also when that note is newer.
      yield* noteWriter(home, 'repository')('shared/team/', 'topic', 'Same topic.', {
        timestamp: '2099-01-01T10:00:00.000Z',
        topic: 'new',
      });

      const saved = yield* save({text: `${text} at most`, topic: 'new'});
      const [alias] = EffectArray.isArray(saved.structured.relatedNotes) ? saved.structured.relatedNotes : [];
      const topicAlias = 'threadnote://memory/tn_topic';
      expect(alias).toMatch(/^threadnote:\/\/memory\/tn_[\w-]+$/u);
      expect(saved.structured.relatedNotes).toEqual([alias, topicAlias]);
      const [hint, ...more] = hints(saved);
      expect(more).toEqual([]);
      expect(hint).toContain(`"Applies to: a retry" (${alias})`);
      expect(hint).toContain('the project, topic, codeRefs and relations of the note that you replace');

      // Both actions work with only the text of the answer and of the note that is replaced.
      const server = new EffectMcpServerAdapter('test', '1.0.0', '');
      registerReadTool(server, config, 'read_context', 'Read.');
      const own = Effect.fn(function* (uri: string) {
        const {content} = yield* server.invokeTool('read_context', {uri});
        const note = EffectArray.join(
          EffectArray.flatMap(content, part => (part.type === 'text' ? [part.text] : [])),
          '\n',
        );
        return {
          codeRefs: EffectString.split(', ')(/^Code evidence .*?\]: (.+)$/mu.exec(note)?.[1] ?? ''),
          project: /project=([^;]+);/u.exec(note)?.[1],
          topic: /topic=([^;]+);/u.exec(note)?.[1],
        };
      });
      const wrong = String(alias);
      const ownOld = yield* own(wrong);
      expect(ownOld).toEqual({codeRefs: ['src/retry.ts'], project: 'repository', topic: 'old'});
      const replaced = yield* save({...ownOld, replaceUri: wrong, text: `${text}.`});
      expect(replaced).toMatchObject({failed: false, uri: old.uri});
      expect(yield* own(wrong)).toEqual(ownOld);

      const [, replaceUri = ''] = /with replaceUri: "([^"]+)"/u.exec(hint) ?? [];
      const [relation = ''] = /\{"type".*?\}/u.exec(hint) ?? [];
      const ownNew = yield* own(replaceUri);
      const linked = yield* save({
        ...ownNew,
        relations: EffectArray.map([wrong, topicAlias], address =>
          JSON.parse(EffectString.replace('<address>', address)(relation)),
        ),
        replaceUri,
        text: `${text} at most`,
      });
      expect(linked).toMatchObject({failed: false, uri: saved.uri});
      expect(hints(linked)).toEqual([]);
      expect(yield* own(replaceUri)).toEqual({codeRefs: ['src/retry.ts'], project: 'repository', topic: 'new'});

      // The relation of the new note counts for the old one also. A note with a relation gets no names.
      expect(hints(yield* save({...ownOld, replaceUri: wrong, text}))).toEqual([]);
      yield* save({text, topic: 'third'});
      expect(hints(yield* save({...ownOld, replaceUri: wrong, text}))).toHaveLength(1);
      expect(hints(yield* save({relations: [{type: 'related_to', uri: topicAlias}], text, topic: 'fourth'}))).toEqual(
        [],
      );
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('the answer has clean titles, one line for each note, and nothing that a reader cannot open', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const {answer, config, saved, write} = yield* makeStoredNotes;
      const uri = yield* write('', 'new', 'The new rule.');
      expect(yield* answer(uri)).toEqual({related: undefined, text: ''});

      // A private and a shared copy of one note count once, and a file name with a line break stops nothing.
      yield* write('', 'copy', 'The copied rule.');
      yield* write('shared/team/', 'copy', 'The copied rule.');
      yield* write('shared/team/', 'line\nbreak', 'Broken name.', {memoryId: undefined});
      const long = `Hidden \u202Etext ${EffectString.repeat(400)('word ')}`;
      yield* write('', 'long', long, {timestamp: '2026-12-02T10:00:00.000Z', topic: 'Retry'});
      const both = yield* answer(uri);
      expect(both.related).toEqual(['threadnote://memory/tn_long', 'threadnote://memory/tn_copy']);
      expect(both.text).toContain('"The copied rule." (threadnote://memory/tn_copy, shared)');
      expect(both.text).toContain('Ask the user before you change a shared note.');
      expect(both.text).toContain('Hidden text word');
      expect(both.text).not.toMatch(/\p{Cf}|\n/u);
      expect(both.text.length).toBeLessThan(1_000);

      // Others read a shared note, so its answer has no private note and no note of another team.
      yield* write('shared/other/', 'other-team', 'The rule of another team.');
      const shared = yield* write('shared/team/', 'shared-new', 'The shared rule.');
      expect((yield* answer(shared)).related).toEqual(['threadnote://memory/tn_copy']);
      const limited = yield* answer(shared, [`${ROOT}/shared/team`]);
      expect(limited.related).toEqual([`${ROOT}/shared/team/durable/projects/p/copy.md`]);
      const outside = yield* answer(uri, [`${ROOT}/shared/other`]);
      expect(outside.related).toEqual([`${ROOT}/shared/other/durable/projects/p/other-team.md`]);
      expect(outside.text).not.toContain('copied rule');

      yield* write('', 'oldest', 'The oldest rule.', {timestamp: '2026-11-01T10:00:00.000Z'});
      const many = yield* answer(uri);
      expect(many.related).toHaveLength(RELATED_NOTES_MAXIMUM);
      expect(many.text).not.toContain('oldest');

      const failing = FileSystem.FileSystem.of({...fs, readDirectory: () => Effect.die('The search failed.')});
      expect(
        yield* withRelatedNotesReceipt(config, saved(uri)).pipe(Effect.provideService(FileSystem.FileSystem, failing)),
      ).toEqual(saved(uri));
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a search that never ends does not hold the answer', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const {config, saved, write} = yield* makeStoredNotes;
      const uri = yield* write('', 'new', 'The new rule.');
      yield* write('', 'old', 'The old rule.');
      const started = yield* Deferred.make<void>();
      const endless = FileSystem.FileSystem.of({
        ...fs,
        readDirectory: () => Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      });
      const answer = yield* withRelatedNotesReceipt(config, saved(uri)).pipe(
        Effect.provideService(FileSystem.FileSystem, endless),
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      yield* TestClock.adjust('2 seconds');
      expect(yield* Fiber.join(answer)).toEqual(saved(uri));
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('the team memory server names no related notes and records no use of a note', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-related-notes-server-'}));
      const objectStore = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
      const remote = yield* makeBareShareRemote(root, SHARE, SEED);
      const {runner} = yield* makeControlledGit;
      const {home, read, remember} = yield* startWriter(root, 'writer', remote, objectStore, runner);
      yield* noteWriter(home, PROJECT, USER)(`shared/${SHARE}/`, 'old', 'Never retry.');
      const saved = yield* remember('durable', 'retry', 'Retry three times.');
      expect(saved.memoryUri).toContain(`/shared/${SHARE}/`);
      expect(saved.relatedNotes).toBeUndefined();
      expect(yield* read(String(saved.memoryUri))).toContain('Retry three times.');
      expect(yield* fs.readDirectory(home)).not.toContain(NOTE_USAGE_DIRECTORY);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );
});
