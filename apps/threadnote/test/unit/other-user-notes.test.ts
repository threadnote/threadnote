import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import * as EffectRecord from 'effect/Record';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {runContextBrief} from '@threadnote/threadnote/context_brief/commands';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {collectDoctorChecks} from '@threadnote/threadnote/lifecycle';
import {runRecall} from '@threadnote/threadnote/memory/commands';
import {runIndexRebuild} from '@threadnote/threadnote/search/commands';
import {EffectMcpServerAdapter} from '../../src/effect/ai/mcp.js';
import {registerContextBriefTool} from '../../src/mcp/server/code_graph.js';
import {registerSearchTool} from '../../src/mcp/server/recall.js';
import {otherUserNotesCheck, otherUserNotesText} from '../../src/other_user_notes.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const fixture = Effect.fn('test.otherUserNotes')(function* (notes: Readonly<Record<string, number>>, user = 'bob') {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-other-user-'}));
  for (const [folder, count] of EffectRecord.toEntries(notes)) {
    const directory = path.join(home, 'data', folder, 'memories/durable/projects/demo');
    yield* fs.makeDirectory(directory, {recursive: true});
    yield* fs.writeFileString(path.join(directory, '.overview.md'), 'not a note');
    for (const index of EffectArray.range(1, count))
      if (count > 0) yield* fs.writeFileString(path.join(directory, `note-${index}.md`), 'SECRET BODY');
  }
  const config: RuntimeConfig = {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    codeGraph: 'off',
    manifestPath: path.join(home, 'manifest.yaml'),
    user,
  };
  return {config, home};
});

const ALICE =
  '2 notes belong to user "alice". To use them, ' +
  (process.platform === 'win32'
    ? 'run `setx THREADNOTE_USER alice`. '
    : 'add `export THREADNOTE_USER=alice` to your shell profile. ') +
  'Open a new terminal, run `threadnote repair`, then restart your agents.';

describe('notes of another user', () => {
  effectIt.effect('names the other users only when the current user has no notes', () =>
    Effect.gen(function* () {
      const text = (notes: Readonly<Record<string, number>>, user?: string) =>
        Effect.flatMap(fixture(notes, user), ({config}) => otherUserNotesText(config));
      expect(yield* text({'local/user/alice': 2, 'local/user/bob': 0})).toContain(ALICE);
      expect(yield* text({'local/user/unknown': 1})).toContain('1 note belongs to user "unknown". To use it,');
      expect(yield* text({'local/user/alice': 2, 'local/user/bob': 1})).toBeUndefined();
      expect(yield* text({'local/user/bob smith': 1, 'other/user/alice': 2})).toBeUndefined();
      expect(yield* text({'local/user/alice': 0})).toBeUndefined();
      const synced = yield* fixture({'local/user/alice': 2});
      const team = `${synced.home}/data/local/user/bob/memories/shared/team/durable`;
      const fs = yield* FileSystem.FileSystem;
      yield* fs.makeDirectory(team, {recursive: true});
      yield* fs.writeFileString(`${team}/synced.md`, 'A note of the team');
      expect(yield* otherUserNotesText(synced.config)).toContain(ALICE);
      const many = yield* text({
        'local/user/a': 1,
        'local/user/b': 3,
        'local/user/c': 2,
        'local/user/d': 5,
        'local/user/e': 4,
      });
      expect(many).toContain('"d" (5), "e" (4), "b" (3) and 2 more');
      expect(many).toMatch(/THREADNOTE_USER[= ]d`/u);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('warns in doctor and in the commands that find no note', () =>
    Effect.gen(function* () {
      const {config, home} = yield* fixture({'local/user/alice': 2});
      const row = {detail: expect.stringContaining(ALICE), status: 'warn'};
      expect(yield* otherUserNotesCheck(config)).toMatchObject([row]);
      // The current user has a note too, and two people can share a home.
      const shared = yield* fixture({'local/user/alice': 2, 'local/user/bob': 1});
      const [check] = yield* otherUserNotesCheck(shared.config);
      expect(check).toMatchObject({detail: expect.stringContaining('"alice" (2)'), status: 'ok'});
      expect(check?.detail).not.toContain('THREADNOTE_USER');
      expect(yield* otherUserNotesCheck((yield* fixture({'local/user/bob': 1})).config)).toEqual([]);
      expect(yield* collectDoctorChecks(config, {})).toContainEqual(expect.objectContaining(row));
      const outputs = {
        brief: yield* captureConsole(runContextBrief(config, {cwd: home, task: 'deployment order'})),
        recall: yield* captureConsole(runRecall(config, {query: 'deployment order'})),
        rebuild: yield* captureConsole(runIndexRebuild(config, {})),
      };
      for (const [name, {output}] of EffectRecord.toEntries(outputs)) {
        expect(output, name).toContain(ALICE);
        expect(output, name).not.toContain('SECRET BODY');
      }
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('warns in the empty answers of the agent tools', () =>
    Effect.gen(function* () {
      const {config, home} = yield* fixture({'local/user/alice': 2});
      const server = new EffectMcpServerAdapter('test', '1.0.0', '');
      registerSearchTool(server, config, 'recall_context', 'Recall', {
        heartbeatMilliseconds: 5_000,
      });
      registerContextBriefTool(server, config);
      const recall = yield* server.invokeTool('recall_context', {
        callerCwd: home,
        query: 'deployment order',
      });
      const brief = yield* server.invokeTool('context_brief', {
        callerCwd: home,
        task: 'deployment order',
      });
      for (const {content} of [recall, brief])
        expect(
          EffectArray.join(
            EffectArray.map(content, part => ('text' in part ? part.text : '')),
            '\n',
          ),
        ).toContain(
          'Tell the user to run `threadnote doctor`. Do not change this yourself. ' +
            'The current user "bob" has no own notes in this home. 2 notes belong to user "alice".',
        );
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );
});
