import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect} from 'vitest';
import {ResourceStore} from '@threadnote/store/resource-store';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {runNativeListTool} from '../../src/mcp/server/memory.js';
import {runListNotes} from '../../src/memory/list_notes.js';
import type {ListOptions} from '@threadnote/threadnote/types';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {provideTestLayer} from '../helpers/effect-layer.js';

const ROOT = 'threadnote://user/tester/memories';
const PERSONAL = `${ROOT}/durable/projects/demo/rule.md`;
const DOT_NAMES = `${ROOT}/durable/projects/.dotfiles/.env-setup.md`;
const SHARED = `${ROOT}/shared/team/durable/projects/demo/shared-rule.md`;

describe('list without an address', () => {
  effectIt.effect('lists personal and shared notes, states its limit, and explains an empty home', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const store = yield* ResourceStore;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-list-notes-'});
      const config: RuntimeConfig = {
        account: 'local',
        agentContextHome: home,
        agentId: 'threadnote',
        manifestPath: path.join(home, 'seed-manifest.yaml'),
        user: 'tester',
      };
      const list = (options: ListOptions) =>
        captureConsole(runListNotes(config, options)).pipe(Effect.map(result => result.output));

      expect(yield* list({})).toContain('threadnote remember "text"');
      expect(yield* list({simple: true})).toBe('');

      const location = {account: 'local', home, user: 'tester'};
      for (const uri of [PERSONAL, DOT_NAMES, SHARED, `${ROOT}/durable/projects/demo/rule.summary.md`])
        yield* store.write(location, uri, 'text\n', {mode: 'create'});
      const memories = path.join(home, 'data', 'local', 'user', 'tester', 'memories');
      for (const folder of ['.git', '.trash']) yield* fs.makeDirectory(path.join(memories, folder));
      const project = 'durable/projects/.dotfiles';
      for (const hidden of [`${project}/.overview.md`, `${project}/._rule.md`, '.git/note.md', '.trash/note.md'])
        yield* fs.writeFileString(path.join(memories, hidden), 'Hidden.\n');
      yield* fs.writeFileString(path.join(memories, 'shared', 'team', 'README.md'), 'Repository file.\n');

      const simple = yield* list({simple: true});
      expect(EffectArray.sort(EffectString.split('\n')(simple), EffectString.Order)).toEqual([
        DOT_NAMES,
        PERSONAL,
        SHARED,
      ]);

      yield* fs.writeFileString(path.join(memories, project, '.DS_Store'), 'Hidden.\n');
      const listed = yield* runNativeListTool(config, {recursive: true, simple: true, uri: ROOT});
      const names = EffectString.split('\n')(listed.content[0].type === 'text' ? listed.content[0].text : '');
      expect(names).toContain(DOT_NAMES);
      expect(EffectArray.filter(names, name => /\/\.(?!dotfiles|env-setup)/u.test(name))).toEqual([]);

      const archived = `${ROOT}/durable/archived/demo/old.md`;
      const teamNamedArchived = `${ROOT}/shared/archived/durable/projects/demo/rule.md`;
      for (const uri of [archived, teamNamedArchived]) yield* store.write(location, uri, 'text\n', {mode: 'create'});
      const marked = EffectString.split('\n')(yield* list({}));
      expect(marked).toContain(teamNamedArchived);
      expect(marked.at(-1)).toBe(`${archived} (archived)`);
      expect(EffectString.split('\n')(yield* list({simple: true})).at(-1)).toBe(archived);
      for (const uri of [archived, teamNamedArchived]) yield* store.remove(location, uri);

      const limited = yield* list({nodeLimit: '1'});
      expect(limited).toContain('3 notes; 1 shown');
      expect(EffectArray.filter(EffectString.split('\n')(limited), EffectString.startsWith(ROOT))).toHaveLength(1);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
