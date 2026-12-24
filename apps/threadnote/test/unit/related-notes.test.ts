import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {formatMemoryDocument, type MemoryMetadata} from '@threadnote/memory/document';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {RELATED_NOTES_MAXIMUM, withRelatedNotesReceipt} from '../../src/memory/related_notes.js';
import {makeLocalDirectoryObjectStore} from '../../src/team_memory_server/object_store.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {makeNoteSaveFixture} from '../helpers/note-save-fixture.js';
import {makeBareShareRemote} from '../helpers/team-memory-server.js';
import {makeControlledGit, PROJECT, SEED, SHARE, startWriter, USER} from '../helpers/team-memory-writer.js';

const HINT = 'the same file or topic';
const ROOT = 'threadnote://user/tester/memories';

/** Writes a note file. `folder` is empty for a private note. */
const noteWriter = (home: string, project: string, user = 'tester') =>
  Effect.fn(function* (folder: string, name: string, body: string, metadata: Partial<MemoryMetadata> = {}) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const relative = `${folder}durable/projects/${project}/${name}.md`;
    const file = path.join(home, 'data/local/user', user, 'memories', relative);
    yield* fs.makeDirectory(path.dirname(file), {recursive: true});
    yield* fs.writeFileString(
      file,
      formatMemoryDocument(
        'MEMORY',
        {
          kind: 'durable',
          memoryId: `tn_${name}`,
          project,
          sourceAgentClient: 'test',
          status: 'active',
          timestamp: '2026-12-01T10:00:00.000Z',
          topic: 'retry',
          ...metadata,
        },
        body,
      ),
    );
    return `${ROOT}/${relative}`;
  });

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
      const {home, save} = yield* makeNoteSaveFixture('threadnote-related-notes-save-');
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
      const relations = [
        {type: 'related_to', uri: alias},
        {type: 'related_to', uri: topicAlias},
      ];
      expect(hints(saved)).toEqual([expect.stringContaining(`"Applies to: a retry" (${alias})`)]);
      expect(hints(saved)[0]).toContain(`replaceUri: "${saved.uri}"`);
      expect(hints(saved)[0]).toContain(JSON.stringify(relations));

      // Both actions work with the text of the answer.
      const linked = yield* save({relations, replaceUri: saved.uri, text: `${text} at most`, topic: 'new'});
      expect(linked).toMatchObject({failed: false});
      expect(hints(linked)).toEqual([]);
      const replaced = yield* save({replaceUri: alias, text: `${text}.`, topic: 'old'});
      expect(replaced).toMatchObject({failed: false, uri: old.uri});
      // The relation of the new note to the old one counts for the old one also.
      expect(hints(replaced)).toEqual([]);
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

  effectIt.effect('the team memory server names no related notes', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-related-notes-server-'}));
      const objectStore = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
      const remote = yield* makeBareShareRemote(root, SHARE, SEED);
      const {runner} = yield* makeControlledGit;
      const {home, remember} = yield* startWriter(root, 'writer', remote, objectStore, runner);
      yield* noteWriter(home, PROJECT, USER)(`shared/${SHARE}/`, 'old', 'Never retry.');
      const saved = yield* remember('durable', 'retry', 'Retry three times.');
      expect(saved.memoryUri).toContain(`/shared/${SHARE}/`);
      expect(saved.relatedNotes).toBeUndefined();
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );
});
