import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect} from 'vitest';
import {ResourceStore} from '@threadnote/store/resource-store';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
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
      for (const hidden of ['durable/projects/.dotfiles/.overview.md', '.git/note.md', '.trash/note.md'])
        yield* fs.writeFileString(path.join(memories, hidden), 'Hidden.\n');
      yield* fs.writeFileString(path.join(memories, 'shared', 'team', 'README.md'), 'Repository file.\n');

      const simple = yield* list({simple: true});
      expect(EffectArray.sort(EffectString.split('\n')(simple), EffectString.Order)).toEqual([
        DOT_NAMES,
        PERSONAL,
        SHARED,
      ]);
      const limited = yield* list({nodeLimit: '1'});
      expect(limited).toContain('3 notes; 1 shown');
      expect(EffectArray.filter(EffectString.split('\n')(limited), EffectString.startsWith(ROOT))).toHaveLength(1);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
