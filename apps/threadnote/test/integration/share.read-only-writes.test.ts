import {testHttpFetch} from '@threadnote/testing/http-fetch';
import {join} from '@threadnote/testing/node-path';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {resolveShareConflict} from '@threadnote/threadnote/effect/share';
import {textFromCallToolResult, writeDurableMemory} from '@threadnote/threadnote/mcp/server/memory';
import {runEnrichMemories, runRemember} from '@threadnote/threadnote/memory/index';
import {runShareSetAccess} from '@threadnote/threadnote/share/admin';
import {
  assertSharedWorktreeFileReady,
  publishShareGitChange,
  writeSharedWorktreeFile,
} from '@threadnote/threadnote/share/git';
import {Array as EffectArray, Effect, FileSystem} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect} from 'vitest';
import {startManagerTestServer} from '../helpers/manager-test-server.js';
import {canonicalResourceFile, failureOf, note, noteFile, rewriteTest, writeIn} from '../helpers/share-sync.js';
import {gitIn} from '../helpers/team-memory-server.js';
import {PROJECT} from '../helpers/team-memory-writer.js';

const FILE = noteFile('before-note');
const MEMORIES = 'threadnote://user/denys/memories';
const URI = `${MEMORIES}/shared/default/${FILE}`;
const REFUSED = 'is read-only; cannot';

describe('a read-only shared team', () => {
  rewriteTest('refuses every write before a file changes', fixture =>
    Effect.gen(function* () {
      const {config, home, remote, stored, worktree} = fixture;
      const fs = yield* FileSystem.FileSystem;
      const edited = note('before-note', 'Changed by a reader.');
      const personal = `${MEMORIES}/durable/projects/${PROJECT}/personal-note.md`;
      yield* runRemember(config, {kind: 'durable', project: PROJECT, text: 'Personal.', topic: 'personal-note'});
      yield* runShareSetAccess(config, {mode: 'read-only'});

      const manager = yield* Effect.acquireRelease(
        Effect.promise(() => startManagerTestServer(config, 'secret')),
        server => Effect.promise(server.close),
      );
      const post = (action: string, body: object) =>
        Effect.promise(async () =>
          (
            await testHttpFetch(`${manager.url}/api/memory/${action}`, {
              body: JSON.stringify({confirm: true, ...body}),
              headers: {authorization: 'Bearer secret', 'content-type': 'application/json'},
              method: 'POST',
            })
          ).text(),
        );
      const move = {kind: 'durable', project: PROJECT, status: 'active', topic: 'other-note'};
      const replace = {kind: 'durable', project: PROJECT, replace: URI, text: 'Changed by a reader.'} as const;

      const memories = join(home, 'data', 'local', 'user', 'denys', 'memories');
      const state = Effect.gen(function* () {
        const files = EffectArray.filter(
          yield* fs.readDirectory(memories, {recursive: true}),
          EffectString.endsWith('.md'),
        ).sort();
        return {
          head: yield* gitIn(worktree, 'rev-parse', 'HEAD'),
          remote: yield* gitIn(remote, 'rev-parse', 'main'),
          status: yield* gitIn(worktree, 'status', '--porcelain'),
          store: yield* Effect.forEach(files, file =>
            Effect.map(fs.readFileString(join(memories, file)), text => [file, text]),
          ),
        };
      });
      const before = yield* state;

      for (const [name, write] of [
        ['remember --replace', failureOf(runRemember(config, replace))],
        ['remember --replace --dry-run', failureOf(runRemember(config, {...replace, dryRun: true}))],
        [
          'remember_context',
          Effect.map(
            writeDurableMemory(config, {
              bodyText: 'Changed by a reader.',
              metadata: {
                kind: 'durable',
                project: PROJECT,
                sourceAgentClient: 'codex',
                status: 'active',
                timestamp: '2026-12-24T00:00:00.000Z',
                topic: 'before-note',
              },
              replaceUri: URI,
            }),
            textFromCallToolResult,
          ),
        ],
        ['manager save', post('save', {expectedContent: yield* stored(FILE), replaceUri: URI, text: edited})],
        ['manager move in the team', post('move', {...move, team: 'default', uri: URI})],
        ['manager move out of the team', post('move', {...move, uri: URI})],
        ['manager move into the team', post('move', {...move, team: 'default', uri: personal})],
        // What a new caller uses, also without a push.
        ['check', failureOf(assertSharedWorktreeFileReady(worktree, FILE, undefined, false, undefined, {push: false}))],
        ['write', failureOf(writeSharedWorktreeFile(worktree, FILE, edited))],
        ['commit', failureOf(publishShareGitChange(worktree, FILE, 'share: update', {push: false}))],
      ] as const) {
        expect(yield* write, name).toContain(
          EffectString.startsWith('manager move')(name) ? `${REFUSED} move memories` : REFUSED,
        );
        expect(yield* state, name).toEqual(before);
      }

      // The keywords of a shared note would change the share.
      const {output} = yield* captureConsole(runEnrichMemories(config, {apply: false, force: true}));
      expect(output).toContain('Memory enrichment: 1 would be processed');
      expect(output).toContain('read-only shared team "default"');
    }),
  );

  rewriteTest('takes the shared version of a conflict', fixture =>
    Effect.gen(function* () {
      const {config, home, stored, worktree} = fixture;
      const fs = yield* FileSystem.FileSystem;
      yield* runShareSetAccess(config, {mode: 'read-only'});
      yield* fs.writeFileString(canonicalResourceFile(home, URI), note('before-note', 'A local edit.'));
      yield* writeIn(
        join(home, 'share'),
        'auto-sync-pending-reindexes.json',
        JSON.stringify({
          teams: {default: [{path: join(worktree, FILE), relativePath: FILE, status: 'modified'}]},
          version: 1,
        }),
      );
      const head = yield* gitIn(worktree, 'rev-parse', 'HEAD');
      yield* resolveShareConflict(config, `default:${FILE}`, {take: 'shared'});
      expect(yield* stored(FILE)).toContain('Before.');
      expect(yield* gitIn(worktree, 'rev-parse', 'HEAD')).toBe(head);
      expect(yield* gitIn(worktree, 'status', '--porcelain')).toBe('');
    }),
  );
});
