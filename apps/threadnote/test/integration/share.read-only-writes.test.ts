import {testHttpFetch} from '@threadnote/testing/http-fetch';
import {join} from '@threadnote/testing/node-path';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {readMemoryWithRelocations} from '@threadnote/memory/relocation';
import {EffectMcpServerAdapter} from '@threadnote/threadnote/effect/ai/mcp';
import {resolveShareConflict, runShareUnpublish} from '@threadnote/threadnote/effect/share';
import {compactPersonalMemoryReferences} from '@threadnote/threadnote/mcp/server/common';
import {textFromCallToolResult, writeDurableMemory} from '@threadnote/threadnote/mcp/server/memory';
import {runArchive, runEnrichMemories, runRemember} from '@threadnote/threadnote/memory/index';
import {runShareSetAccess} from '@threadnote/threadnote/share/admin';
import {
  assertSharedWorktreeFileReady,
  publishShareGitChange,
  writeSharedWorktreeFile,
} from '@threadnote/threadnote/share/git';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {Array as EffectArray, Effect, FileSystem} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect} from 'vitest';
import {registerArchiveTool} from '../../src/mcp/server/archive.js';
import {startManagerTestServer} from '../helpers/manager-test-server.js';
import {canonicalResourceFile, failureOf, note, noteFile, rewriteTest, writeIn} from '../helpers/share-sync.js';
import {gitIn} from '../helpers/team-memory-server.js';
import {PROJECT} from '../helpers/team-memory-writer.js';

const FILE = noteFile('before-note');
const MEMORIES = 'threadnote://user/denys/memories';
const URI = `${MEMORIES}/shared/default/${FILE}`;
const REFUSED = 'is read-only; cannot';

/** Each file of the memories, and the two Git repositories. */
const stateOf = ({home, remote, worktree}: {home: string; remote: string; worktree: string}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const memories = join(home, 'data', 'local', 'user', 'denys', 'memories');
    const files = EffectArray.filter(
      yield* fs.readDirectory(memories, {recursive: true}),
      EffectString.endsWith('.md'),
    ).sort();
    return {
      head: yield* gitIn(worktree, 'rev-parse', 'HEAD'),
      receipts: yield* fs
        .readDirectory(join(memories, '..', 'private', 'memory-relocations'), {recursive: true})
        .pipe(Effect.orElseSucceed(() => [])),
      remote: yield* gitIn(remote, 'rev-parse', 'main'),
      status: yield* gitIn(worktree, 'status', '--porcelain'),
      store: yield* Effect.forEach(files, file =>
        Effect.map(fs.readFileString(join(memories, file)), text => [file, text]),
      ),
    };
  });

/** Each way to archive one address. */
const archiveAttempts = (config: RuntimeConfig, uri: string) => {
  const server = new EffectMcpServerAdapter('test', '1', 'archive fixture');
  registerArchiveTool(server, config, 'archive_context', 'Archive.');
  return [
    ['archive', failureOf(runArchive(config, uri, {}))],
    ['archive --dry-run', failureOf(runArchive(config, uri, {dryRun: true}))],
    [
      'archive_context',
      Effect.map(server.invokeTool('archive_context', {uri: compactPersonalMemoryReferences(uri, 'denys')}), result => {
        expect(result.isError).toBe(true);
        return JSON.stringify(result.content);
      }),
    ],
  ] as const;
};

describe('a read-only shared team', () => {
  rewriteTest('refuses every write before a file changes', fixture =>
    Effect.gen(function* () {
      const {config, stored, worktree} = fixture;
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

      const state = stateOf(fixture);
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
      for (const [name, archive] of [
        ...archiveAttempts(config, URI),
        ['manager archive', post('archive', {uri: URI})],
      ] as const) {
        const answer = yield* archive;
        expect(answer, name).toContain('read-only access');
        expect(answer, name).not.toContain('share unpublish');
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

describe('an archive of a shared note', () => {
  rewriteTest('changes nothing, and names steps that work', fixture =>
    Effect.gen(function* () {
      const {config, onRemote, sync, worktree} = fixture;
      const personal = `${MEMORIES}/${FILE}`;
      const steps = [
        'threadnote share sync --team default',
        `threadnote share unpublish ${URI} --team default`,
        `threadnote archive ${personal}`,
      ];
      const before = yield* stateOf(fixture);
      for (const [name, archive] of archiveAttempts(config, URI)) {
        const answer = yield* archive;
        for (const step of steps) expect(answer, name).toContain(`\`${step}\``);
        expect(yield* stateOf(fixture), name).toEqual(before);
      }
      const folder = yield* failureOf(runArchive(config, EffectString.replace(/\/[^/]+$/u, '')(URI), {}));
      expect(folder).toContain('Nothing changed');
      expect(folder).not.toContain('share unpublish');

      yield* sync({team: 'default'});
      yield* runShareUnpublish(config, URI, {team: 'default'});
      yield* runArchive(config, personal, {});
      yield* sync({team: 'default'});
      expect(yield* failureOf(onRemote(FILE))).not.toBe('no failure');
      expect(yield* gitIn(worktree, 'status', '--porcelain')).toBe('');
      const archived = yield* readMemoryWithRelocations(config, URI);
      expect(archived.canonicalUri).toContain('/memories/durable/archived/');
      expect(archived.content).toContain('Before.');
    }),
  );

  rewriteTest('needs a readable team list, and accepts a reviewed cleanup or a note of a removed team', fixture =>
    Effect.gen(function* () {
      const {config, home, stored} = fixture;
      const other = `${MEMORIES}/shared/default/${noteFile('after-note')}`;
      yield* runArchive(config, other, {
        consolidationCleanup: {key: EffectString.repeat(64)('a'), timestamp: '2026-12-25T00:00:00.000Z'},
      });
      expect(yield* stored(noteFile('after-note'))).toBeUndefined();

      yield* writeIn(join(home, 'share'), 'teams.json', '{broken');
      const before = yield* stateOf(fixture);
      for (const [name, archive] of archiveAttempts(config, URI)) {
        expect(yield* archive, name).toContain('Could not parse teams file');
        expect(yield* stateOf(fixture), name).toEqual(before);
      }

      yield* writeIn(join(home, 'share'), 'teams.json', JSON.stringify({teams: {}, version: 1}));
      yield* runArchive(config, URI, {});
      expect(yield* stored(FILE)).toBeUndefined();
      expect((yield* readMemoryWithRelocations(config, URI)).content).toContain('Before.');
    }),
  );
});
