import {Database} from 'bun:sqlite';
import {ingestSharedWorktree} from '@threadnote/threadnote/share/sync';
import {Array as EffectArray, Record as EffectRecord} from 'effect';
import {basename, dirname, join} from '@threadnote/testing/node-path';
import {it as effectIt} from '@effect/vitest';
import {Effect, Exit, FileSystem} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {loadRecallIndexData, recallIndexDatabaseFilename} from '@threadnote/recall/index';
import {clearAutoShareStateForTest, refreshSharedReposInBackground} from '@threadnote/threadnote/share/index';
import {runShareConflictResolveTool, runSharePublishTool} from '@threadnote/threadnote/mcp/server/share';
import {
  listShareConflicts as listShareConflictsEffect,
  resolveShareConflict as resolveShareConflictEffect,
  runShareInit as runShareInitEffect,
  runSharePublish,
  runShareUnpublish,
  runShareSync as runShareSyncEffect,
  syncSharedReposBeforeAgentRead as syncSharedReposBeforeAgentReadEffect,
} from '@threadnote/threadnote/effect/share';
import {EffectMcpServerRegistry} from '@threadnote/threadnote/effect/ai/mcp';
import {registerReadTool, registerSearchTool} from '@threadnote/threadnote/mcp/server/recall';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {runShareSetUrl as runShareSetUrlEffect} from '@threadnote/threadnote/share/admin';
import {
  MAX_SHARE_PURGE_TOMBSTONE_BYTES,
  SHARE_PURGE_TOMBSTONE_FILE,
  sharePurgePathHash,
} from '@threadnote/threadnote/share/purge_tombstone';
import {
  readShareReport,
  shareSyncDoctorChecks,
  shareSyncNoticesForCli,
} from '@threadnote/threadnote/share/sync_notices';
import {runRemember} from '@threadnote/threadnote/memory/index';
import {publishShareGitChange} from '@threadnote/threadnote/share/git';
import {runCommand} from '@threadnote/threadnote/utils';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {gitIdentity, gitIn} from '../helpers/team-memory-server.js';
import {
  gitLeaks,
  LEAKED,
  LEAKED_URI,
  leaksIn,
  NEWER_SECRET,
  prepareVectors,
  purge as serverPurge,
  SECRET,
  setup as setupServer,
  writeLeakedNote,
} from '../helpers/team-memory-purge.js';
import {PROJECT, remoteHas, USER} from '../helpers/team-memory-writer.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import * as EffectString from 'effect/String';
import {
  canonicalResourceFile,
  decodeShareTeamsFile,
  note,
  noteFile,
  LEAKED_NOTE,
  NEWER_LEAKED_NOTE,
  PURGED_VERSIONS,
  tombstonesOf,
  failureOf,
  writeIn,
  commitIn,
  rewriteFixture,
  rewriteTest,
  runPrinted,
  SYSTEM_PATH,
  withEnvironment,
} from '../helpers/share-sync.js';

const databasesIn = (directory: string) =>
  Effect.flatMap(FileSystem.FileSystem, fs =>
    Effect.map(fs.readDirectory(directory, {recursive: true}), files =>
      EffectArray.map(EffectArray.filter(files, EffectString.endsWith('.sqlite')), file => join(directory, file)),
    ),
  );

/** Gives the local copy a text that Git never had, so that a sync does not replace it by another memory. */
const editStored = (home: string, relativePath: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const file = canonicalResourceFile(home, `threadnote://user/denys/memories/shared/default/${relativePath}`);
    yield* fs.writeFileString(file, `${yield* fs.readFileString(file)}\n\nA local edit.`);
  });

/** Moves the log of a database into its file, so the file alone can be copied. */
const checkpointed = (file: string) =>
  Effect.sync(() => {
    const database = new Database(file);
    database.query('PRAGMA wal_checkpoint(TRUNCATE)').all();
    database.close();
  });

describe('share sync after the remote history was rewritten', () => {
  effectIt.effect('a laptop recovers from a purge by the team memory server', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const {remote, root, start} = yield* setupServer();
      const writer = yield* start();
      yield* writeLeakedNote(writer);
      const config: RuntimeConfig = {
        account: 'local',
        agentContextHome: join(root, 'laptop'),
        agentId: 'threadnote',
        manifestPath: join(root, 'laptop', 'seed-manifest.yaml'),
        user: USER,
      };
      yield* runShareInitEffect(config, remote, {team: 'docs'});
      yield* Effect.addFinalizer(() => Effect.sync(clearAutoShareStateForTest));
      const worktree = join(config.agentContextHome, 'share', 'worktrees', 'docs');
      yield* gitIdentity(worktree);
      const registry = new EffectMcpServerRegistry();
      registerSearchTool(registry, config, 'recall_context', 'Recall.', {heartbeatMilliseconds: 100});
      registerReadTool(registry, config, 'read_context', 'Read.');
      const read = Effect.map(registry.invokeTool('read_context', {uri: LEAKED_URI}), JSON.stringify);
      const recall = Effect.map(registry.invokeTool('recall_context', {query: 'leaked note'}), JSON.stringify);
      const indexed = Effect.map(loadRecallIndexData(config, {includeInactive: false}), data =>
        EffectArray.map(data.candidates, ({uri}) => uri),
      );
      expect(yield* read).toContain(NEWER_SECRET);
      expect(yield* indexed).toContain(LEAKED_URI);
      expect(yield* recall).toContain('leaked-note');
      yield* commitIn(worktree, 'laptop note', {[noteFile('laptop-note')]: note('laptop-note', 'Not pushed.')});

      expect((yield* serverPurge(writer))?.state).toBe('success');
      const purgedHead = yield* gitIn(remote, 'rev-parse', 'main');
      const {output} = yield* captureConsole(runShareSyncEffect(config, {team: 'docs'}));

      expect(output).toContain('was rewritten');
      expect(output).toContain('keeps 1 unpushed file change(s)');
      // Only the kept memory is new on the remote, on top of the purged history.
      expect(yield* gitIn(remote, 'rev-parse', 'main^')).toBe(purgedHead);
      expect(yield* gitIn(remote, 'diff', '--name-only', purgedHead, 'main')).toBe(noteFile('laptop-note'));
      expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
      expect(yield* gitLeaks(worktree, 'all')).toEqual([]);
      expect(yield* leaksIn(join(config.agentContextHome, 'data'))).toEqual([]);
      expect(yield* read).toContain('does not exist');
      expect(yield* indexed).not.toContain(LEAKED_URI);
      expect(yield* recall).not.toContain('leaked-note');
      expect(yield* fs.exists(join(worktree, noteFile('laptop-note')))).toBe(true);
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  rewriteTest('a normal sync rebases as before and reports no rewrite', ({onRemote, purge, seed, sync, worktree}) =>
    Effect.gen(function* () {
      yield* purge();
      yield* sync();
      yield* commitIn(seed, 'a colleague', {[noteFile('colleague-note')]: note('colleague-note', 'Remote.')});
      yield* gitIn(seed, 'push', 'origin', 'main');
      const remoteHead = yield* gitIn(seed, 'rev-parse', 'HEAD');
      yield* commitIn(worktree, 'my first commit', {[noteFile('first-note')]: note('first-note', 'One.')});
      yield* commitIn(worktree, 'my second commit', {[noteFile('second-note')]: note('second-note', 'Two.')});

      const output = yield* sync();

      expect(output).not.toMatch(/rewritten|Dropped|old history/u);
      expect(yield* gitIn(worktree, 'log', '--format=%s', `${remoteHead}..HEAD`)).toBe(
        'my second commit\nmy first commit',
      );
      expect(yield* onRemote(noteFile('second-note'))).toContain('Two.');
      // The reflog is still there: nothing was cleaned up.
      expect(yield* gitIn(worktree, 'reflog', 'show', 'main')).toContain('rebase');
    }),
  );

  rewriteTest(
    'keeps every kind of unpushed change after a background fetch, also over a second purge',
    ({config, expectPurged, home, onRemote, purge, remote, seed, stored, sync, worktree}) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const glob = `durable/projects/${PROJECT}/[a]*-data.json`;
        yield* commitIn(worktree, 'committed', {
          [noteFile('committed-note')]: note('committed-note', 'Committed.'),
          [noteFile('edited-note')]: note('edited-note', 'Edited on the laptop.'),
        });
        yield* gitIn(worktree, 'mv', noteFile('moved-note'), noteFile('renamed-note'));
        yield* writeIn(worktree, noteFile('staged-note'), note('staged-note', 'Staged.'));
        yield* gitIn(worktree, 'add', noteFile('staged-note'));
        yield* writeIn(worktree, noteFile('committed-note'), note('committed-note', 'Committed, then changed.'));
        yield* fs.remove(join(worktree, noteFile('deleted-note')));
        yield* writeIn(worktree, glob, '{}');
        yield* writeIn(worktree, noteFile('untracked-note'), note('untracked-note', 'Untracked.'));
        // A colleague deletes a note after the laptop synced it; it must not come back.
        yield* gitIn(seed, 'rm', '--quiet', noteFile('after-note'));
        yield* gitIn(seed, 'commit', '--quiet', '-m', 'delete');
        yield* purge();
        yield* refreshSharedReposInBackground(config, true);
        const purgedHead = yield* gitIn(remote, 'rev-parse', 'main');

        const output = yield* sync();

        expect(output).toContain('was rewritten');
        expect(output).not.toContain('Dropped');
        yield* expectPurged;
        expect(yield* gitIn(remote, 'diff', '--name-status', '--no-renames', purgedHead, 'main')).toBe(
          EffectArray.join(
            [
              `A\t${glob}`,
              `A\t${noteFile('committed-note')}`,
              `D\t${noteFile('deleted-note')}`,
              `M\t${noteFile('edited-note')}`,
              `D\t${noteFile('moved-note')}`,
              `A\t${noteFile('renamed-note')}`,
              `A\t${noteFile('staged-note')}`,
              `A\t${noteFile('untracked-note')}`,
            ],
            '\n',
          ),
        );
        expect(yield* onRemote(noteFile('committed-note'))).toContain('Committed, then changed.');
        expect(yield* stored(noteFile('untracked-note'))).toContain('Untracked.');
        expect(yield* stored(noteFile('deleted-note'))).toBeUndefined();
        expect(yield* stored(noteFile('after-note'))).toBeUndefined();

        // The next purge rewrites the new history, which holds the laptop's own pushed commit.
        yield* gitIn(seed, 'fetch', '--quiet');
        yield* gitIn(seed, 'reset', '--quiet', '--hard', 'origin/main');
        const second = noteFile('staged-note');
        yield* purge(tombstonesOf([note('staged-note', 'Staged.')], second, 2), second);
        yield* writeIn(worktree, noteFile('last-note'), note('last-note', 'Last.'));
        expect(yield* sync()).toContain('keeps 1 unpushed file change(s)');
        expect(yield* stored(second)).toBeUndefined();
        expect(yield* onRemote(noteFile('last-note'))).toContain('Last.');
        expect(yield* gitIn(remote, 'ls-tree', '-r', '--name-only', 'main')).not.toContain(second);
        expect(yield* leaksIn(home, ['Staged.'])).toEqual([]);
      }),
  );

  rewriteTest(
    'drops and reports a local change of the purged memory',
    ({expectPurged, onRemote, purge, sync, worktree}) =>
      Effect.gen(function* () {
        const changed = `${NEWER_LEAKED_NOTE}\nA remark of the laptop.\n`;
        yield* commitIn(worktree, 'change', {[LEAKED]: changed});
        yield* writeIn(worktree, LEAKED, `${changed}\nMore.\n`);
        yield* writeIn(worktree, noteFile('kept-note'), note('kept-note', 'Kept.'));
        yield* purge();
        const output = yield* sync();
        expect(output).toContain('keeps 1 unpushed file change(s)');
        expect(output).toContain(`Dropped the local change of ${LEAKED}`);
        yield* expectPurged;
        expect(yield* onRemote(noteFile('kept-note'))).toContain('Kept.');
        expect(yield* sync()).not.toMatch(/rewritten|Dropped/u);
      }),
  );

  rewriteTest(
    'drops a local change after a purge that could only delete the file',
    ({onRemote, remote, seed, stored, sync, worktree}) =>
      Effect.gen(function* () {
        yield* commitIn(worktree, 'change', {
          [LEAKED]: `${NEWER_LEAKED_NOTE}\nA remark of the laptop.\n`,
          [noteFile('kept-note')]: note('kept-note', 'Kept.'),
        });
        yield* gitIn(seed, 'rm', '--quiet', LEAKED);
        yield* commitIn(seed, 'cloud: purge a memory', {[SHARE_PURGE_TOMBSTONE_FILE]: tombstonesOf(PURGED_VERSIONS)});
        yield* gitIn(seed, 'push', 'origin', 'main');
        const purgedHead = yield* gitIn(remote, 'rev-parse', 'main');
        const output = yield* sync();
        expect(output).not.toContain('rewritten');
        expect(output).toContain(`Dropped the local change of ${LEAKED}`);
        expect(yield* stored(LEAKED)).toBeUndefined();
        expect(yield* gitIn(remote, 'log', '--format=', '--name-only', `${purgedHead}..main`)).toBe(
          noteFile('kept-note'),
        );
        expect(yield* onRemote(noteFile('kept-note'))).toContain('Kept.');
      }),
  );

  rewriteTest(
    'does not push the old history that an older Threadnote rebased onto the new one',
    ({expectPurged, purge, remote, sync, worktree}) =>
      Effect.gen(function* () {
        yield* commitIn(worktree, 'laptop', {[noteFile('kept-note')]: note('kept-note', 'Kept.')});
        yield* purge();
        yield* gitIn(worktree, 'fetch', '--quiet');
        yield* gitIn(worktree, 'rebase', '--quiet', 'origin/main');
        expect(yield* gitLeaks(worktree, 'reachable')).not.toEqual([]);
        yield* gitIn(worktree, 'merge-base', '--is-ancestor', 'origin/main', 'HEAD');
        yield* sync();
        yield* expectPurged;
        expect(yield* remoteHas(remote, noteFile('kept-note'))).toBe(true);
      }),
  );

  rewriteTest(
    'recognizes the old history without any record of the earlier remote branch',
    ({config, expectPurged, purge, remote, seed, sync, worktree}) =>
      Effect.gen(function* () {
        yield* commitIn(worktree, 'laptop', {[noteFile('kept-note')]: note('kept-note', 'Kept.')});
        yield* gitIn(seed, 'rm', '--quiet', noteFile('after-note'));
        yield* gitIn(seed, 'commit', '--quiet', '-m', 'delete');
        yield* purge();
        yield* refreshSharedReposInBackground(config, true);
        yield* gitIn(worktree, 'reflog', 'expire', '--expire=now', '--all');
        yield* sync();
        yield* expectPurged;
        expect(yield* remoteHas(remote, noteFile('kept-note'))).toBe(true);
        expect(yield* remoteHas(remote, noteFile('after-note'))).toBe(false);
      }),
  );

  rewriteTest(
    'replaces the purged memory in the store when a new one has its path',
    ({config, purge, remote, seed, stored, worktree}) =>
      Effect.gen(function* () {
        yield* purge();
        const replacement = note('leaked-note', 'A harmless note.', 'another-memory');
        yield* commitIn(seed, 'a new memory', {[LEAKED]: replacement});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* refreshSharedReposInBackground(config, true);

        // The automatic sync before a read recovers too when the laptop has no local work.
        const result = yield* syncSharedReposBeforeAgentReadEffect(config);

        expect(result.syncedTeams).toEqual(['default']);
        expect(EffectArray.join(result.warnings, '\n')).toContain('was rewritten');
        expect(yield* stored(LEAKED)).toContain('A harmless note.');
        expect(yield* gitIn(worktree, 'rev-parse', 'HEAD')).toBe(yield* gitIn(remote, 'rev-parse', 'main'));
        expect(yield* gitIn(worktree, 'cat-file', '--batch-all-objects', '--batch')).not.toContain('zanzibar');
      }),
  );

  rewriteTest(
    'the automatic sync leaves local work for a manual sync',
    ({config, expectPurged, onRemote, purge, sync, worktree}) =>
      Effect.gen(function* () {
        yield* purge();
        yield* refreshSharedReposInBackground(config, true);
        const edited = noteFile('edited-note');
        yield* writeIn(worktree, edited, note('edited-note', 'Not committed.'));
        const dirty = yield* syncSharedReposBeforeAgentReadEffect(config);
        expect(dirty.syncedTeams).toEqual([]);
        expect(EffectArray.join(dirty.warnings, '\n')).toMatch(/was rewritten.*uncommitted changes/u);
        yield* commitIn(worktree, 'laptop');
        const ahead = yield* syncSharedReposBeforeAgentReadEffect(config);
        expect(ahead.syncedTeams).toEqual([]);
        expect(EffectArray.join(ahead.warnings, '\n')).toContain('local commits ahead');
        yield* sync();
        yield* expectPurged;
        expect(yield* onRemote(edited)).toContain('Not committed.');
      }),
  );

  rewriteTest('a read-only clone moves to the new history', ({config, expectPurged, purge}) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const teamsFile = join(config.agentContextHome, 'share', 'teams.json');
      const teams = decodeShareTeamsFile(yield* fs.readFileString(teamsFile));
      yield* fs.writeFileString(
        teamsFile,
        JSON.stringify({...teams, teams: {default: {...teams.teams.default, access: 'read-only'}}}),
      );
      yield* purge();
      yield* refreshSharedReposInBackground(config, true);
      const {output} = yield* captureConsole(runShareSyncEffect(config, {}));
      expect(output).toContain('was rewritten');
      expect(output).toContain('push disabled');
      yield* expectPurged;
    }),
  );

  rewriteTest(
    'a conflict stops as in every sync, and the sync after it finishes the recovery',
    ({expectPurged, onRemote, purge, seed, sync, worktree}) =>
      Effect.gen(function* () {
        const edited = noteFile('edited-note');
        yield* commitIn(worktree, 'laptop', {[edited]: note('edited-note', 'From the laptop.')});
        yield* commitIn(seed, 'colleague', {[edited]: note('edited-note', 'From a colleague.')});
        yield* purge();
        expect(yield* failureOf(sync())).toContain('reported conflicts');
        // Another sync does not take the conflict markers as the content.
        expect(yield* failureOf(sync())).toContain('unfinished Git operation');
        expect(yield* gitIn(worktree, 'ls-files', '--unmerged')).toContain(edited);
        yield* writeIn(worktree, edited, note('edited-note', 'From both.'));
        yield* gitIn(worktree, 'add', edited);
        yield* gitIn(worktree, '-c', 'core.editor=true', 'rebase', '--continue');
        yield* sync();
        yield* expectPurged;
        expect(yield* onRemote(edited)).toContain('From both.');
      }),
  );

  rewriteTest(
    'a failure at any step loses nothing, and the next sync finishes',
    ({expectPurged, gitdir, home, onRemote, purge, stored, sync, worktree}) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const kept = noteFile('kept-note');
        const hooks = join(gitdir, 'hooks');
        const pending = join(home, 'share', 'auto-sync-pending-reindexes.json');
        const hook = (name: string, body: string) =>
          Effect.gen(function* () {
            yield* fs.makeDirectory(hooks, {recursive: true});
            yield* fs.writeFileString(join(hooks, name), `#!/bin/sh\n${body}\n`);
            yield* fs.chmod(join(hooks, name), 0o755);
          });
        yield* writeIn(worktree, kept, note('kept-note', 'Kept.'));
        yield* writeIn(worktree, LEAKED, `${NEWER_LEAKED_NOTE}\nA remark of the laptop.\n`);
        yield* purge();

        // After the move to the commit with the kept work, before the rebase.
        yield* hook('pre-rebase', 'exit 1');
        expect(yield* failureOf(sync())).toContain('rebase');
        expect(yield* gitIn(worktree, 'show', `HEAD:${kept}`)).toContain('Kept.');
        yield* fs.remove(join(hooks, 'pre-rebase'));

        // After the rebase, before the ingest: the hook makes the pending file unreadable.
        yield* hook('post-rewrite', `mv '${pending}' '${pending}.saved'; mkdir '${pending}'`);
        yield* failureOf(sync());
        expect(yield* gitIn(worktree, 'merge-base', '--is-ancestor', 'origin/main', 'HEAD')).toBe('');
        expect(yield* stored(LEAKED)).toContain(NEWER_SECRET);
        yield* fs.remove(join(hooks, 'post-rewrite'));
        yield* fs.remove(pending, {recursive: true});
        yield* fs.rename(`${pending}.saved`, pending);
        clearAutoShareStateForTest();

        // After the ingest, in the cleanup: another garbage collection holds the lock of the clone.
        const host = yield* Effect.map(runCommand('hostname', []), result => EffectString.trim(result.stdout));
        yield* fs.writeFileString(join(gitdir, 'gc.pid'), `${process.pid} ${host}`);
        expect(yield* sync()).toContain('the next sync tries again');
        expect(yield* stored(LEAKED)).toBeUndefined();
        yield* fs.remove(join(gitdir, 'gc.pid'));
        yield* sync();
        yield* expectPurged;
        expect(yield* onRemote(kept)).toContain('Kept.');
      }),
  );

  rewriteTest(
    'keeps and reports the branches, tags and stashes that still hold the old history',
    ({purge, sync, worktree}) =>
      Effect.gen(function* () {
        yield* gitIn(worktree, 'branch', 'mine');
        yield* gitIn(worktree, 'branch', 'early', 'HEAD~4');
        yield* gitIn(worktree, 'tag', 'old-tag');
        yield* writeIn(worktree, noteFile('edited-note'), note('edited-note', 'Stashed first.'));
        yield* gitIn(worktree, 'stash');
        yield* writeIn(worktree, noteFile('edited-note'), note('edited-note', 'Stashed second.'));
        yield* gitIn(worktree, 'stash');
        yield* purge();
        const output = yield* sync();
        expect(output).toMatch(
          /still hold it: refs\/heads\/mine, refs\/tags\/old-tag, stash@\{0\}, stash@\{1\}\. Delete them/u,
        );
        expect(yield* gitIn(worktree, 'show', `mine:${LEAKED}`)).toContain(NEWER_SECRET);
        expect(yield* gitIn(worktree, 'stash', 'show', '-p', 'stash@{1}')).toContain('Stashed first.');
      }),
  );

  effectIt.effect.each([
    ['damaged', 'file', '{"version": 1, "entries": [{"pathHash": "x"}]}'],
    ['too large', 'file', EffectString.repeat(MAX_SHARE_PURGE_TOMBSTONE_BYTES + 1)(' ')],
    ['a directory', 'directory', 'text'],
    ['a link', 'link', 'README.md'],
    ['without the local version', 'file', tombstonesOf(['another text'])],
  ] as const)('a tombstone file that is %s drops no local work', ([label, kind, content]) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const {onRemote, purge, seed, sync, worktree} = yield* rewriteFixture;
      yield* purge();
      const file = join(seed, SHARE_PURGE_TOMBSTONE_FILE);
      yield* fs.remove(file);
      if (kind === 'link') yield* fs.symlink(content, file);
      else
        yield* writeIn(seed, kind === 'file' ? SHARE_PURGE_TOMBSTONE_FILE : `${SHARE_PURGE_TOMBSTONE_FILE}/x`, content);
      yield* gitIn(seed, 'add', '--all');
      yield* gitIn(seed, 'commit', '--quiet', '--amend', '-m', 'forged');
      yield* gitIn(seed, 'push', '--force', 'origin', 'main');
      yield* commitIn(worktree, 'laptop', {
        [LEAKED]: `${NEWER_LEAKED_NOTE}\nA remark of the laptop.\n`,
        [noteFile('kept-note')]: note('kept-note', 'Kept.'),
      });
      if (label !== 'without the local version') {
        // Without a readable record nothing says that the memory must go, so the user decides.
        expect(yield* failureOf(sync())).toMatch(/without a purge record.*is damaged.*--accept-rewrite/su);
      }
      // The changed file is a conflict for the user, not a drop, and the user can end it.
      expect(yield* failureOf(sync({acceptRewrite: true}))).toContain('reported conflicts');
      expect(yield* gitIn(worktree, 'show', `REBASE_HEAD:${LEAKED}`)).toContain('A remark of the laptop.');
      yield* gitIn(worktree, 'rm', '--quiet', LEAKED);
      yield* gitIn(worktree, '-c', 'core.editor=true', 'rebase', '--continue');
      yield* sync();
      expect(yield* onRemote(noteFile('kept-note'))).toContain('Kept.');
    }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
  );

  rewriteTest(
    'never commits a local change or deletion of the tombstone file',
    ({onRemote, purge, remote, sync, worktree}) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const file = join(worktree, SHARE_PURGE_TOMBSTONE_FILE);
        yield* fs.writeFileString(file, 'local before the first purge');
        yield* purge();
        yield* sync();
        const committed = yield* onRemote(SHARE_PURGE_TOMBSTONE_FILE);
        const history = gitIn(remote, 'log', '--format=%s', 'main', '--', SHARE_PURGE_TOMBSTONE_FILE);
        for (const change of [
          fs.remove(file),
          Effect.andThen(fs.writeFileString(file, 'staged'), gitIn(worktree, 'add', '--all')),
          Effect.andThen(fs.writeFileString(file, 'committed'), commitIn(worktree, 'a local commit')),
        ]) {
          yield* change;
          yield* sync();
          expect(yield* fs.readFileString(file).pipe(Effect.map(EffectString.trim))).toBe(committed);
          expect(yield* history).toBe('cloud: purge a memory');
        }
      }),
  );

  rewriteTest(
    'a damaged .gitmodules, a submodule and attributes in the share stop nothing',
    ({config, onRemote, purge, seed, sync, worktree}) =>
      Effect.gen(function* () {
        const head = yield* gitIn(seed, 'rev-parse', 'HEAD');
        yield* writeIn(seed, '.gitmodules', '[damaged\n');
        yield* writeIn(seed, '.gitattributes', '*.md text eol=crlf\n');
        yield* gitIn(seed, 'add', '--force', '.gitmodules', '.gitattributes');
        yield* gitIn(seed, 'update-index', '--add', '--cacheinfo', `160000,${head},module`);
        yield* gitIn(seed, 'commit', '--quiet', '-m', 'damage');
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* sync();
        yield* writeIn(worktree, noteFile('kept-note'), note('kept-note', 'Kept.'));
        yield* purge();
        yield* refreshSharedReposInBackground(config, true);
        expect(yield* sync()).toContain('keeps 1 unpushed file change(s)');
        expect(yield* onRemote(noteFile('kept-note'))).toContain('Kept.');
        expect(yield* gitLeaks(worktree, 'all')).toEqual([]);
      }),
  );

  rewriteTest(
    'a new URL of the same remote keeps the old history away, also when the tombstone file is damaged',
    ({config, purge, remote, root, sync, worktree}) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const renamed = join(root, 'renamed.git');
        yield* fs.symlink(remote, renamed);
        yield* purge('damaged');
        yield* runShareSetUrlEffect(config, renamed, {});
        expect(yield* sync({acceptRewrite: true})).toContain('tombstone file');
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
        expect(yield* gitIn(worktree, 'show', `HEAD:${noteFile('before-note')}`)).toContain('Before.');
      }),
  );

  rewriteTest(
    'a damaged tombstone file stops a sync that does not know what the remote already had',
    ({config, purge, remote, seed, stored, sync, worktree}) =>
      Effect.gen(function* () {
        yield* commitIn(worktree, 'laptop', {[noteFile('kept-note')]: note('kept-note', 'Kept.')});
        yield* purge('damaged');
        // An agent read fetched the new history, and then Git dropped the known positions.
        yield* refreshSharedReposInBackground(config, true);
        yield* gitIn(worktree, 'reflog', 'expire', '--expire=now', '--all');
        const head = yield* gitIn(worktree, 'rev-parse', 'HEAD');
        const target = yield* gitIn(seed, 'rev-parse', 'main');
        expect(yield* failureOf(sync())).toMatch(/is damaged on the remote.*changed no memory/u);
        expect(yield* gitIn(worktree, 'rev-parse', 'HEAD')).toBe(head);
        expect(yield* gitIn(remote, 'rev-parse', 'main')).toBe(target);
        expect(yield* stored(noteFile('before-note'))).toContain('Before.');
      }),
  );

  rewriteTest(
    'a failed Git read stops the sync, changes nothing, and the next sync works',
    ({expectPurged, onRemote, purge, remote, root, sync, worktree}) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* commitIn(worktree, 'laptop', {[noteFile('kept-note')]: note('kept-note', 'Kept.')});
        yield* purge();
        const head = yield* gitIn(worktree, 'rev-parse', 'HEAD');
        const remoteHead = yield* gitIn(remote, 'rev-parse', 'main');
        const real = EffectString.trim((yield* runCommand('which', ['git'])).stdout);
        const directory = join(root, 'failing-git');
        yield* fs.makeDirectory(directory);
        for (const read of [
          'rev-parse --absolute-git-dir',
          'for-each-ref --format=%(HEAD)',
          'merge-base --fork-point',
          'reflog show',
          'merge-base --all',
          'merge-base --independent',
          'rev-list --count',
          'ls-tree -l',
          'cat-file blob',
          'diff --raw',
        ]) {
          yield* fs.writeFileString(
            join(directory, 'git'),
            `#!/bin/sh\ncase "$*" in *'${read}'*) echo 'a failed read' >&2; exit 128;; esac\nexec '${real}' "$@"\n`,
          );
          yield* fs.chmod(join(directory, 'git'), 0o755);
          const failure = yield* withEnvironment('PATH', `${directory}:${SYSTEM_PATH}`, failureOf(sync()));
          expect(failure, read).toContain('a failed read');
          expect(yield* gitIn(worktree, 'rev-parse', 'HEAD'), read).toBe(head);
          expect(yield* gitIn(remote, 'rev-parse', 'main'), read).toBe(remoteHead);
        }
        yield* sync();
        yield* expectPurged;
        expect(yield* onRemote(noteFile('kept-note'))).toContain('Kept.');
      }),
  );

  rewriteTest(
    'a history and a change list over the output limit of a command hide nothing',
    ({expectPurged, purge, seed, sync, worktree}) =>
      Effect.gen(function* () {
        yield* runCommand('git', ['fast-import', '--quiet', '--date-format=now'], {
          cwd: seed,
          input: new TextEncoder().encode(
            `reset refs/heads/main\nfrom refs/heads/main^0\n\n${EffectString.repeat(60)('commit refs/heads/main\ncommitter Test <test@example.com> now\ndata 5\nempty\n\n')}`,
          ),
        });
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* sync();
        // Only the old history has them: to rewrite each one takes most of the time.
        yield* gitIn(seed, 'reset', '--quiet', '--hard', 'main~60');
        yield* commitIn(
          seed,
          'many files',
          EffectRecord.fromEntries(
            EffectArray.makeBy(30, index => [
              `durable/projects/${PROJECT}/${EffectString.repeat(8)('long-name-')}${index}.txt`,
              'x',
            ]),
          ),
        );
        yield* purge();
        yield* commitIn(worktree, 'laptop', {[noteFile('kept-note')]: note('kept-note', 'Kept.')});
        const output = yield* withEnvironment('THREADNOTE_COMMAND_MAX_OUTPUT_BYTES', '2200', sync());
        expect(output).toContain('was rewritten');
        yield* expectPurged;
      }),
  );

  rewriteTest('an automatic sync makes no copy of a purged text that came back into a file', fixture =>
    Effect.gen(function* () {
      const {config, expectPurged, purge, seed, sync, worktree} = fixture;
      yield* purge();
      yield* sync();
      yield* gitIn(seed, 'pull', '--rebase', 'origin', 'main');
      yield* commitIn(seed, 'news', {[noteFile('after-note')]: note('after-note', 'News.')});
      yield* gitIn(seed, 'push', 'origin', 'main');
      yield* writeIn(worktree, noteFile('before-note'), LEAKED_NOTE);
      yield* syncSharedReposBeforeAgentReadEffect(config);
      expect(yield* readShareReport(config, 'default', 'replaced')).toEqual([]);
      yield* expectPurged;
    }),
  );

  rewriteTest(
    'a manual sync names the memories that another rewrite removes, and the automatic sync does not follow it',
    ({config, rewrite, seed, stored, sync, worktree}) =>
      Effect.gen(function* () {
        const lost = noteFile('after-note');
        yield* rewrite(lost);
        yield* gitIn(seed, 'push', '--force', 'origin', 'main');
        yield* refreshSharedReposInBackground(config, true);
        const head = yield* gitIn(worktree, 'rev-parse', 'HEAD');
        const result = yield* syncSharedReposBeforeAgentReadEffect(config);
        expect(result.syncedTeams).toEqual([]);
        expect(EffectArray.join(result.warnings, '\n')).toMatch(/no new purge record.*share sync/u);
        // The sync ran in the background, so the next read says it, once.
        const registry = new EffectMcpServerRegistry();
        registerReadTool(registry, config, 'read_context', 'Read.');
        const uri = `threadnote://user/denys/memories/shared/default/${lost}`;
        const read = Effect.map(registry.invokeTool('read_context', {uri}), JSON.stringify);
        expect(yield* read).toMatch(/automatic sync stopped\. Run `threadnote share sync`\. Shared team: default\./u);
        expect(yield* read).not.toContain('automatic sync stopped');
        expect(yield* shareSyncNoticesForCli(config)).toEqual([expect.stringContaining('no new purge record')]);
        expect(yield* shareSyncNoticesForCli(config)).toEqual([]);
        expect(yield* shareSyncDoctorChecks(config)).toMatchObject([{status: 'warn'}]);
        expect(yield* gitIn(worktree, 'rev-parse', 'HEAD')).toBe(head);
        expect(yield* stored(lost)).toContain('After.');
        // A manual sync stops too, until the user says that the memory can go.
        expect(yield* failureOf(sync())).toMatch(new RegExp(`does not have.*${lost}.*removed nothing`, 'u'));
        expect(yield* gitIn(worktree, 'rev-parse', 'HEAD')).toBe(head);
        expect(yield* stored(lost)).toContain('After.');
        const accepted = yield* sync({acceptRewrite: true});
        expect(accepted).toContain(`does not have 1 memory file(s), so this sync removes them here: ${lost}.`);
        const [, backup = ''] = /Kept a copy of \S+ in (.+)\. If its text/u.exec(accepted) ?? [];
        expect(yield* (yield* FileSystem.FileSystem).readFileString(join(backup, 'previous.md'))).toContain('After.');
        expect(yield* stored(lost)).toBeUndefined();
        expect(yield* shareSyncDoctorChecks(config)).toEqual([]);
      }),
  );

  rewriteTest('the warning of an earlier check does not come back after a good manual sync', ({config, remote, sync}) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const automaticSync = Effect.gen(function* () {
        // Each command is a new process, which knows only the files.
        clearAutoShareStateForTest();
        yield* syncSharedReposBeforeAgentReadEffect(config);
        return yield* shareSyncDoctorChecks(config);
      });
      yield* fs.rename(remote, `${remote}.away`);
      expect(yield* automaticSync).toMatchObject([{status: 'warn'}]);
      yield* fs.rename(`${remote}.away`, remote);
      yield* sync();
      expect(yield* automaticSync).toEqual([]);
    }),
  );

  rewriteTest('the automatic sync says that a local commit waits', ({config, sync, worktree}) =>
    Effect.gen(function* () {
      yield* commitIn(worktree, 'waits', {[noteFile('waiting-note')]: note('waiting-note', 'Waits.')});
      clearAutoShareStateForTest();
      yield* syncSharedReposBeforeAgentReadEffect(config);
      expect(yield* shareSyncNoticesForCli(config)).toEqual([expect.stringContaining('has local commits ahead')]);
      yield* sync();
      clearAutoShareStateForTest();
      yield* syncSharedReposBeforeAgentReadEffect(config);
      expect(yield* shareSyncDoctorChecks(config)).toEqual([]);
    }),
  );

  rewriteTest(
    'doctor names what an automatic sync could not remove after a purge, until a manual sync',
    ({config, home, purge, stored, sync, worktree}) =>
      Effect.gen(function* () {
        yield* gitIn(worktree, 'branch', 'mine');
        const backup = join(home, 'share', 'conflict-backups', '2026-01-01', 'default', LEAKED);
        yield* writeIn(backup, 'local.md', 'A text of the user.');
        yield* purge();
        yield* refreshSharedReposInBackground(config, true);
        yield* syncSharedReposBeforeAgentReadEffect(config);
        expect(yield* stored(LEAKED)).toBeUndefined();
        yield* syncSharedReposBeforeAgentReadEffect(config);
        expect(yield* shareSyncDoctorChecks(config)).toMatchObject([
          {detail: expect.stringMatching(/Purged text can still be on this computer.*heads\/mine.*conflict-backups/u)},
        ]);
        expect(yield* sync()).toMatch(/an earlier automatic sync reported: .*heads\/mine/u);
        expect(yield* shareSyncDoctorChecks(config)).toEqual([]);
      }),
  );

  rewriteTest(
    'an earlier purge whose record is gone does not explain another rewrite',
    ({purge, rewrite, seed, stored, sync}) =>
      Effect.gen(function* () {
        const lost = noteFile('after-note');
        yield* purge();
        yield* gitIn(seed, 'rm', '--quiet', SHARE_PURGE_TOMBSTONE_FILE);
        yield* gitIn(seed, 'commit', '--quiet', '-m', 'remove the file');
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* sync();
        // The commit of the purge gets another ID too.
        yield* rewrite(lost);
        yield* gitIn(seed, 'push', '--force', 'origin', 'main');
        expect(yield* failureOf(sync())).toContain(lost);
        expect(yield* stored(lost)).toContain('After.');
      }),
  );

  rewriteTest(
    'a forced push of an older history removes no memory, and the printed command brings the memory back',
    ({onRemote, root, seed, stored, sync}) =>
      Effect.gen(function* () {
        const lost = noteFile('colleague-note');
        yield* commitIn(seed, 'a colleague', {[lost]: note('colleague-note', 'The only copy.')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* sync();
        yield* gitIn(seed, 'push', '--force', 'origin', 'HEAD~1:main');
        const failure = yield* failureOf(sync());
        expect(failure).toContain(lost);
        expect(yield* stored(lost)).toContain('The only copy.');
        expect(yield* runPrinted(root, failure, '', '')).toHaveLength(1);
        expect(yield* onRemote(lost)).toContain('The only copy.');
        yield* sync();
        expect(yield* stored(lost)).toContain('The only copy.');
      }),
  );

  rewriteTest(
    'a forced push that drops commits that only a fetch brought does not stop the sync or delete them',
    ({config, seed, stored, sync, worktree}) =>
      Effect.gen(function* () {
        const lost = noteFile('colleague-note');
        yield* commitIn(seed, 'a colleague', {[lost]: note('colleague-note', 'The only copy.')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        const dropped = yield* gitIn(seed, 'rev-parse', 'HEAD');
        yield* refreshSharedReposInBackground(config, true);
        yield* gitIn(seed, 'push', '--force', 'origin', 'HEAD~1:main');
        yield* sync();
        expect(yield* stored(lost)).toBeUndefined();
        expect(yield* gitIn(worktree, 'show', `${dropped}:${lost}`)).toContain('The only copy.');
      }),
  );

  rewriteTest(
    'no text of a purged memory stays in the search indexes and its conflict backups',
    ({config, home, purge, seed, sync}) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const big = noteFile('big-note');
        const text = note(
          'big-note',
          EffectArray.join(
            EffectArray.makeBy(600, index => `qwyjibo line ${index}`),
            '\n',
          ),
        );
        yield* commitIn(seed, 'big', {[big]: text});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* sync();
        yield* loadRecallIndexData(config, {includeInactive: false});
        yield* loadRecallIndexData(config, {includeInactive: true});
        const backups = join(home, 'share', 'conflict-backups', '2026-01-01', 'default');
        yield* writeIn(join(backups, big), 'shared.md', text);
        yield* writeIn(join(backups, big), 'local.md', 'A text of the user.');
        yield* writeIn(join(backups, noteFile('before-note')), 'local.md', 'Another backup.');
        expect(yield* leaksIn(join(home, 'indexes'), ['qwyjibo'])).not.toEqual([]);
        yield* purge(tombstonesOf([text], big), big);
        const output = yield* sync();
        expect(output).toContain(`hold another text, so they stay: ${join(backups, big)}`);
        expect(yield* leaksIn(home, ['qwyjibo'])).toEqual([]);
        expect(yield* fs.readFileString(join(backups, big, 'local.md'))).toBe('A text of the user.');
        expect(yield* fs.exists(join(backups, noteFile('before-note'), 'local.md'))).toBe(true);
        yield* loadRecallIndexData(config, {includeInactive: false});
        expect(yield* leaksIn(home, ['qwyjibo'])).toEqual([]);
      }),
  );

  rewriteTest(
    'a new memory replaces a purged one that the laptop changed, also after a crash before the ingest',
    ({gitdir, home, purge, seed, stored, sync, worktree}) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const pending = join(home, 'share', 'auto-sync-pending-reindexes.json');
        yield* commitIn(worktree, 'laptop', {
          [LEAKED]: `${NEWER_LEAKED_NOTE}\nA remark of the laptop.\n`,
          [noteFile('kept-note')]: note('kept-note', 'Kept.'),
        });
        yield* purge();
        yield* commitIn(seed, 'a new memory', {[LEAKED]: note('leaked-note', 'A harmless note.', 'another-memory')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* writeIn(
          gitdir,
          'hooks/post-rewrite',
          `#!/bin/sh\nmv '${pending}' '${pending}.saved'; mkdir '${pending}'\n`,
        );
        yield* fs.chmod(join(gitdir, 'hooks', 'post-rewrite'), 0o755);
        yield* failureOf(sync());
        expect(yield* stored(LEAKED)).toContain(NEWER_SECRET);
        yield* fs.remove(join(gitdir, 'hooks', 'post-rewrite'));
        yield* fs.remove(pending, {recursive: true});
        yield* fs.rename(`${pending}.saved`, pending);
        clearAutoShareStateForTest();
        // A later version of the new memory does not hide that the store still has the purged one.
        const later = note('leaked-note', 'A harmless note, second version.', 'another-memory');
        yield* commitIn(seed, 'a later version', {[LEAKED]: later});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* sync();
        expect(yield* stored(LEAKED)).toContain('second version');
      }),
  );

  for (const base of ['purged', 'gone'] as const)
    rewriteTest(`a pending change whose earlier version is ${base} stops no sync`, fixture =>
      Effect.gen(function* () {
        const {expectPurged, home, purge, seed, stored, sync, worktree} = fixture;
        const fs = yield* FileSystem.FileSystem;
        const pending = join(home, 'share', 'auto-sync-pending-reindexes.json');
        const old = yield* gitIn(worktree, 'rev-parse', 'HEAD');
        if (base === 'purged') {
          // Git has the deletion of a colleague, and the store still has the version that is purged now.
          yield* gitIn(seed, 'rm', '--quiet', LEAKED);
          yield* commitIn(seed, 'colleague deletes');
          yield* gitIn(seed, 'push', 'origin', 'main');
          yield* gitIn(worktree, 'pull', '--quiet', '--rebase', 'origin', 'main');
        }
        const change = {
          path: join(worktree, LEAKED),
          previousRevision: base === 'gone' ? EffectString.repeat(40)('a') : old,
          relativePath: LEAKED,
          status: 'removed',
        };
        yield* purge();
        if (base === 'gone') {
          yield* sync();
          yield* expectPurged;
        }
        yield* commitIn(seed, 'a new memory', {[LEAKED]: note('leaked-note', 'A harmless note.', 'another-memory')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* fs.writeFileString(pending, JSON.stringify({teams: {default: [change]}, version: 1}));
        clearAutoShareStateForTest();
        yield* sync();
        expect(yield* stored(LEAKED)).toContain('A harmless note.');
        expect(yield* fs.exists(pending)).toBe(false);
      }),
    );

  rewriteTest(
    'a memory that came back while a conflict was open stays in the store',
    ({config, purge, seed, stored, sync, worktree}) =>
      Effect.gen(function* () {
        const restored = noteFile('after-note');
        yield* commitIn(worktree, 'laptop', {[noteFile('edited-note')]: note('edited-note', 'From the laptop.')});
        yield* gitIn(seed, 'rm', '--quiet', restored);
        yield* commitIn(seed, 'colleague', {[noteFile('edited-note')]: note('edited-note', 'From a colleague.')});
        yield* purge();
        expect(yield* failureOf(sync())).toContain('reported conflicts');
        yield* gitIn(worktree, 'rebase', '--abort');
        yield* commitIn(seed, 'restore', {
          [restored]: note('after-note', 'After.'),
          [noteFile('edited-note')]: note('edited-note', 'Original.'),
        });
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* runShareSyncEffect(config, {});
        expect(yield* stored(restored)).toContain('After.');
      }),
  );

  /** The purged text under another topic, name and header. */
  const COPY = noteFile('copied-leak');
  const COPY_NOTE = EffectString.replace(
    '\n\n',
    '\nrelation: depends_on threadnote://user/denys/memories/durable/projects/mobile-app/other.md\n\n',
  )(note('copied-leak', NEWER_SECRET));
  const PERSONAL_COPY = `threadnote://user/denys/memories/${COPY}`;

  rewriteTest('drops a renamed purged memory and waiting copies with another header', fixture =>
    Effect.gen(function* () {
      const {expectPurged, onRemote, purge, seed, stored, sync, worktree} = fixture;
      const [renamed, cleaned] = [noteFile('renamed-leak'), noteFile('cleaned-copy')];
      const [live, moved, deleted] = [noteFile('live-note'), noteFile('moved-live'), noteFile('deleted-note')];
      const raw = 'skills/raw.md';
      yield* commitIn(seed, 'notes with the texts of a later purge', {
        [deleted]: note('deleted-note', 'Deleted by the user.'),
        [live]: note('live-note', 'Also purged.'),
      });
      yield* gitIn(seed, 'push', 'origin', 'main');
      yield* sync();
      yield* gitIn(worktree, 'mv', live, moved);
      yield* gitIn(worktree, 'mv', LEAKED, renamed);
      yield* gitIn(worktree, 'rm', '--quiet', deleted);
      yield* commitIn(worktree, 'rename');
      yield* commitIn(worktree, 'copies', {
        [COPY]: COPY_NOTE,
        [noteFile('edited-note')]: note('edited-note', SECRET),
        [cleaned]: note('cleaned-copy', SECRET),
        [raw]: `${SECRET}\n`,
      });
      yield* commitIn(worktree, 'clean', {[cleaned]: note('cleaned-copy', 'A clean text.')});
      const purgedToo = ['Also purged.', 'Deleted by the user.'];
      yield* purge(
        tombstonesOf([...PURGED_VERSIONS, ...EffectArray.map(purgedToo, text => note('leaked-note', text))]),
      );
      const output = yield* sync();
      for (const name of ['renamed-leak', 'copied-leak', 'edited-note', 'raw'])
        expect(output).toMatch(
          new RegExp(`Dropped the local change of .*${name}\\.md.*: the team purged its text`, 'u'),
        );
      yield* expectPurged;
      expect(yield* onRemote(noteFile('edited-note'))).toContain('Original.');
      expect(yield* stored(noteFile('edited-note'))).toContain('Original.');
      // A deletion goes out when no dropped copy has its text.
      expect(yield* failureOf(onRemote(deleted))).not.toBe('no failure');
      // The team keeps its note when the renamed copy is dropped.
      expect(output).toMatch(/Did not delete .*live-note\.md/u);
      expect(yield* onRemote(live)).toContain('Also purged.');
      expect(yield* stored(live)).toContain('Also purged.');
      expect(yield* onRemote(cleaned)).toContain('A clean text.');
    }),
  );

  for (const surface of ['command', 'agent tool'] as const)
    rewriteTest(`a publish by ${surface} never sends a copy of a text whose purge this clone did not see`, fixture =>
      Effect.gen(function* () {
        const {config, home, purge, remote, stored, worktree} = fixture;
        const file = canonicalResourceFile(home, PERSONAL_COPY);
        yield* writeIn(dirname(file), basename(file), COPY_NOTE);
        yield* purge();
        const publish =
          surface === 'command'
            ? failureOf(runSharePublish(config, PERSONAL_COPY, {}))
            : Effect.map(runSharePublishTool(config, PERSONAL_COPY, {}), result => JSON.stringify(result));
        expect(yield* publish).toContain('The team purged this text, or deleted');
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
        expect(yield* gitLeaks(worktree, 'reachable')).toEqual([]);
        expect(yield* stored(COPY)).toBeUndefined();
        expect(yield* publish).toContain('The team purged this text');
        expect(yield* (yield* FileSystem.FileSystem).exists(file)).toBe(true);
      }),
    );

  for (const state of ['damaged', 'deleted'])
    rewriteTest(`no copy goes out after a colleague ${state} the purge record`, fixture =>
      Effect.gen(function* () {
        const {config, home, purge, remote, seed, sync} = fixture;
        yield* purge();
        yield* sync();
        if (state === 'deleted') yield* gitIn(seed, 'rm', '--quiet', SHARE_PURGE_TOMBSTONE_FILE);
        yield* commitIn(seed, 'record', state === 'deleted' ? {} : {[SHARE_PURGE_TOMBSTONE_FILE]: state});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* sync();
        const file = canonicalResourceFile(home, PERSONAL_COPY);
        yield* writeIn(dirname(file), basename(file), COPY_NOTE);
        expect(yield* failureOf(runSharePublish(config, PERSONAL_COPY, {}))).toContain('The team purged this text');
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
      }),
    );

  rewriteTest('a write to a memory that the team purged meanwhile says what happened to it', fixture =>
    Effect.gen(function* () {
      const {config, onRemote, purge, seed, sync, worktree} = fixture;
      const uri = `threadnote://user/denys/memories/shared/default/${LEAKED}`;
      yield* purge();
      yield* commitIn(seed, 'a new memory', {[LEAKED]: note('leaked-note', 'A new note.', 'another-memory')});
      yield* gitIn(seed, 'push', 'origin', 'main');
      const before = yield* gitIn(worktree, 'rev-parse', 'HEAD');
      const replace = runRemember(config, {kind: 'durable', replace: uri, text: 'A harmless edit.'});
      expect(yield* failureOf(replace)).toContain('so Threadnote did not update it');
      expect(yield* onRemote(LEAKED)).toContain('A new note.');
      expect(yield* gitIn(worktree, 'rev-parse', 'HEAD')).not.toBe(before);
      expect(yield* sync()).toContain('No upstream changes');
    }),
  );

  rewriteTest('an unpublish of a memory that the team purged meanwhile names the copy to delete', fixture =>
    Effect.gen(function* () {
      const {config, purge, remote} = fixture;
      yield* purge();
      const uri = `threadnote://user/denys/memories/shared/default/${LEAKED}`;
      const {output} = yield* captureConsole(runShareUnpublish(config, uri, {}));
      expect(output).toContain(`threadnote forget threadnote://user/denys/memories/${LEAKED}`);
      expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
    }),
  );

  rewriteTest('an unpublish of a purged memory keeps the new memory of the team at its address', fixture =>
    Effect.gen(function* () {
      const {config, home, onRemote, purge, seed, stored, sync} = fixture;
      yield* purge();
      yield* commitIn(seed, 'a new memory', {[LEAKED]: note('leaked-note', 'A new note.', 'another-memory')});
      yield* gitIn(seed, 'push', 'origin', 'main');
      const uri = `threadnote://user/denys/memories/shared/default/${LEAKED}`;
      expect(yield* failureOf(runShareUnpublish(config, uri, {}))).toContain('so nothing was unpublished');
      const personal = canonicalResourceFile(home, `threadnote://user/denys/memories/${LEAKED}`);
      expect(yield* (yield* FileSystem.FileSystem).exists(personal)).toBe(false);
      yield* sync();
      expect(yield* stored(LEAKED)).toContain('A new note.');
      expect(yield* onRemote(LEAKED)).toContain('A new note.');
    }),
  );

  rewriteTest('an accepted rewrite keeps no copy of a purged text', fixture =>
    Effect.gen(function* () {
      const {purge, seed, sync} = fixture;
      yield* purge();
      yield* sync();
      yield* commitIn(seed, 'by hand', {[COPY]: COPY_NOTE});
      yield* gitIn(seed, 'push', 'origin', 'main');
      yield* sync();
      yield* gitIn(seed, 'push', '--force', 'origin', 'HEAD~1:main');
      expect(yield* failureOf(sync())).toContain('--accept-rewrite');
      expect(yield* sync({acceptRewrite: true})).toMatch(/Kept no copy of .*copied-leak\.md/u);
    }),
  );

  rewriteTest('a replace never sends a purged text, and no later write sends a commit that holds one', fixture =>
    Effect.gen(function* () {
      const {config, onRemote, purge, remote, stored, sync, worktree} = fixture;
      const target = noteFile('edited-note');
      const replace = failureOf(
        runRemember(config, {
          kind: 'durable',
          replace: `threadnote://user/denys/memories/shared/default/${target}`,
          text: NEWER_SECRET,
        }),
      );
      yield* purge();
      expect(yield* replace).toContain('or purged this text, so Threadnote did not update it');
      expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
      expect(yield* stored(target)).toContain('Original.');
      expect(yield* replace).toContain('The team purged this text');
      yield* commitIn(worktree, 'by hand', {[COPY]: COPY_NOTE});
      const push = publishShareGitChange(worktree, target, 'share: another write');
      expect(yield* failureOf(push)).toMatch(/hold a text that the team purged, in .*copied-leak\.md/u);
      yield* sync();
      expect(yield* onRemote(target)).toContain('Original.');
      expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
    }),
  );

  rewriteTest(
    'reports a linked worktree and recorded conflict resolutions that hold the old history',
    ({gitdir, purge, root, sync, worktree}) =>
      Effect.gen(function* () {
        yield* gitIn(worktree, 'worktree', 'add', '--quiet', '--detach', join(root, 'linked'));
        yield* writeIn(gitdir, 'rr-cache/0123/preimage', 'Recorded.');
        yield* purge();
        const output = yield* sync();
        expect(output).toContain('because a linked worktree or the reflog of another branch still holds it');
        expect(output).toContain('Git recorded conflict resolutions');
      }),
  );

  /** A memory with enough lines that its text also stays in the free pages of an index, synced and indexed. */
  const indexedNote = ({config, seed, sync}: Effect.Success<typeof rewriteFixture>) =>
    Effect.gen(function* () {
      const path = noteFile('big-note');
      const text = note(
        'big-note',
        EffectArray.join(
          EffectArray.makeBy(600, index => `qwyjibo line ${index}`),
          '\n',
        ),
      );
      yield* commitIn(seed, 'big', {[path]: text});
      yield* gitIn(seed, 'push', 'origin', 'main');
      yield* sync();
      yield* loadRecallIndexData(config, {includeInactive: false});
      yield* loadRecallIndexData(config, {includeInactive: true});
      return {path, text};
    });

  for (const before of ['deleted', 'edited', 'left alone'] as const)
    rewriteTest(`no purged text stays in the search indexes when the memory was ${before} before its purge`, fixture =>
      Effect.gen(function* () {
        const {config, gitdir, home, purge, seed, stored, sync} = fixture;
        const {path, text} = yield* indexedNote(fixture);
        const clean = note('big-note', 'A clean text.');
        if (before === 'deleted') yield* gitIn(seed, 'rm', '--quiet', path);
        if (before === 'edited') yield* writeIn(seed, path, clean);
        if (before !== 'left alone') {
          yield* commitIn(seed, before);
          yield* gitIn(seed, 'push', 'origin', 'main');
          yield* sync();
          yield* loadRecallIndexData(config, {includeInactive: false});
        }
        expect(yield* leaksIn(join(home, 'indexes'), ['qwyjibo'])).not.toEqual([]);
        // A damaged record only repeats the cleanup.
        yield* writeIn(gitdir, 'threadnote-share-cleaned-purges', 'index');
        if (before === 'left alone') {
          // The server could not rewrite the history.
          yield* gitIn(seed, 'rm', '--quiet', path);
          yield* commitIn(seed, 'cloud: purge a memory', {[SHARE_PURGE_TOMBSTONE_FILE]: tombstonesOf([text], path)});
          yield* gitIn(seed, 'push', 'origin', 'main');
        } else {
          yield* purge(tombstonesOf([text], path), path);
          if (before === 'edited') {
            yield* commitIn(seed, 'the clean memory', {[path]: clean});
            yield* gitIn(seed, 'push', 'origin', 'main');
          }
        }
        yield* sync();
        expect(yield* leaksIn(join(home, 'indexes'), ['qwyjibo'])).toEqual([]);
        if (before === 'edited') expect(yield* stored(path)).toContain('A clean text.');
        // Nothing is left to do, so the next sync does not compact again.
        const index = join(home, 'indexes', 'lexical', 'marker.sqlite');
        yield* writeIn(dirname(index), 'marker.sqlite', 'no database');
        expect(yield* sync()).not.toContain('search indexes');
      }),
    );

  /** What the message says when the text must go. The copy of a memory without a purge record is in no other place. */
  const deleteCopies = (home: string) =>
    Effect.flatMap(FileSystem.FileSystem, fs =>
      fs.remove(join(home, 'share', 'conflict-backups'), {force: true, recursive: true}),
    );

  for (const tombstone of ['never there', 'removed'] as const)
    rewriteTest(
      `a rewrite whose tombstone file was ${tombstone} cleans the indexes, and again when a reader held them`,
      fixture =>
        Effect.gen(function* () {
          const {home, purge, rewrite, seed, stored, sync} = fixture;
          const {path, text} = yield* indexedNote(fixture);
          if (tombstone === 'removed') {
            yield* purge(tombstonesOf([text], path), path);
            yield* gitIn(seed, 'rm', '--quiet', SHARE_PURGE_TOMBSTONE_FILE);
            yield* commitIn(seed, 'remove the file');
          } else yield* rewrite(path);
          yield* gitIn(seed, 'push', '--force', 'origin', 'main');
          const indexes = join(home, 'indexes');
          const lexical = yield* databasesIn(join(indexes, 'lexical'));
          expect(lexical).not.toEqual([]);
          // An open read transaction keeps the old pages in the log.
          yield* Effect.acquireUseRelease(
            Effect.sync(() =>
              EffectArray.map(lexical, file => {
                const reader = new Database(file, {readonly: true});
                reader.run('BEGIN');
                reader.query('SELECT count(*) FROM documents').get();
                return reader;
              }),
            ),
            () =>
              Effect.gen(function* () {
                const output = yield* sync({acceptRewrite: true});
                expect(output).toContain('from the search indexes; the next `threadnote share sync` tries again');
                expect(yield* stored(path)).toBeUndefined();
                expect(yield* leaksIn(indexes, ['qwyjibo'])).not.toEqual([]);
              }),
            readers =>
              Effect.sync(() => {
                for (const reader of readers) reader.close();
              }),
          );
          expect(yield* sync()).not.toContain('search indexes');
          if (tombstone === 'never there') yield* deleteCopies(home);
          expect(yield* leaksIn(home, ['qwyjibo'])).toEqual([]);
          // Nothing is left to do, so the next sync does not compact again.
          yield* writeIn(join(indexes, 'lexical'), 'marker.sqlite', 'no database');
          expect(yield* sync()).not.toContain('search indexes');
        }),
    );

  for (const rewritten of [true, false])
    rewriteTest(
      `an unfinished vector build keeps no purged text of a memory that exists again, ${rewritten ? 'new' : 'same'} history`,
      fixture =>
        Effect.gen(function* () {
          const {config, home, purge, seed, stored, sync} = fixture;
          const {path, text} = yield* indexedNote(fixture);
          const vectors = join(home, 'indexes', 'vectors');
          expect(yield* prepareVectors(config)).toBe('embed');
          expect(yield* leaksIn(vectors, ['qwyjibo'])).not.toEqual([]);
          if (rewritten) yield* purge(tombstonesOf([text], path), path);
          else {
            // The server could not rewrite the history.
            yield* gitIn(seed, 'rm', '--quiet', path);
            yield* commitIn(seed, 'cloud: purge a memory', {[SHARE_PURGE_TOMBSTONE_FILE]: tombstonesOf([text], path)});
          }
          yield* commitIn(seed, 'the clean memory', {[path]: note('big-note', 'A clean wombat.')});
          yield* gitIn(seed, 'push', 'origin', 'main');
          expect(yield* sync()).not.toContain('search indexes');
          expect(yield* leaksIn(home, ['qwyjibo'])).toEqual([]);
          expect(yield* stored(path)).toContain('A clean wombat.');
          const {candidates} = yield* loadRecallIndexData(config, {includeInactive: false});
          expect(EffectArray.some(candidates, ({uri}) => EffectString.endsWith(path)(uri))).toBe(true);
          // The build starts again, from the store.
          expect(yield* leaksIn(vectors, ['wombat'])).toEqual([]);
          expect(yield* prepareVectors(config)).toBe('embed');
          expect(yield* leaksIn(vectors, ['wombat'])).not.toEqual([]);
          expect(yield* leaksIn(home, ['qwyjibo'])).toEqual([]);
        }),
    );

  rewriteTest('a sync finishes the cleanup when the index of active memories missed the removal', fixture =>
    Effect.gen(function* () {
      const {gitdir, home, rewrite, seed, stored, sync} = fixture;
      const fs = yield* FileSystem.FileSystem;
      const {path} = yield* indexedNote(fixture);
      const active = join(home, 'indexes', 'lexical', recallIndexDatabaseFilename(false));
      yield* checkpointed(active);
      yield* fs.copyFile(active, join(home, 'before.sqlite'));
      yield* rewrite(path);
      yield* gitIn(seed, 'push', '--force', 'origin', 'main');
      yield* sync({acceptRewrite: true});
      expect(yield* stored(path)).toBeUndefined();
      // A process that was killed after the removal from the store leaves the index and the record of before.
      for (const suffix of ['-wal', '-shm']) yield* fs.remove(`${active}${suffix}`, {force: true});
      yield* fs.rename(join(home, 'before.sqlite'), active);
      yield* writeIn(gitdir, 'threadnote-share-index-cleanup', `killed\n${sharePurgePathHash(path)}\n`);
      yield* deleteCopies(home);
      expect(yield* leaksIn(home, ['qwyjibo'])).not.toEqual([]);
      expect(yield* sync()).not.toContain('search indexes');
      expect(yield* leaksIn(home, ['qwyjibo'])).toEqual([]);
    }),
  );

  rewriteTest('a rewrite of old versions only leaves no text in an old index generation or a vector build', fixture =>
    Effect.gen(function* () {
      const {config, home, seed, stored, sync} = fixture;
      const fs = yield* FileSystem.FileSystem;
      const {path} = yield* indexedNote(fixture);
      const lexical = join(home, 'indexes', 'lexical');
      const name = recallIndexDatabaseFilename(false);
      expect(yield* prepareVectors(config)).toBe('embed');
      yield* checkpointed(join(lexical, name));
      // What a recovery of the index leaves: the pointer names the new generation, and the old one stays.
      yield* fs.makeDirectory(join(lexical, 'generations'), {recursive: true});
      yield* fs.copyFile(join(lexical, name), join(lexical, 'generations', 'active-new.sqlite'));
      yield* writeIn(
        lexical,
        EffectString.replace('.sqlite', '.pointer.json')(name),
        JSON.stringify({database: 'generations/active-new.sqlite', version: 1}),
      );
      yield* commitIn(seed, 'clean', {[path]: note('big-note', 'A clean text.')});
      yield* gitIn(seed, 'push', 'origin', 'main');
      yield* sync();
      yield* gitIn(seed, 'reset', '--quiet', '--soft', 'HEAD~2');
      yield* gitIn(seed, 'commit', '--quiet', '-m', 'one commit');
      yield* gitIn(seed, 'push', '--force', 'origin', 'main');
      expect(yield* leaksIn(lexical, ['qwyjibo'])).not.toEqual([]);
      expect(yield* sync()).not.toContain('search indexes');
      expect(yield* leaksIn(home, ['qwyjibo'])).toEqual([]);
      expect(yield* stored(path)).toContain('A clean text.');
      const {candidates} = yield* loadRecallIndexData(config, {includeInactive: false});
      expect(EffectArray.some(candidates, ({uri}) => EffectString.endsWith(path)(uri))).toBe(true);
      expect(yield* fs.exists(join(lexical, 'generations', 'active-new.sqlite'))).toBe(true);
    }),
  );

  for (const tombstone of [true, false])
    rewriteTest(
      `the indexes are cleaned again after the store took the place of a purged memory, ${tombstone ? 'with' : 'without'} a tombstone`,
      fixture =>
        Effect.gen(function* () {
          const {home, purge, rewrite, seed, stored, sync} = fixture;
          const {path, text} = yield* indexedNote(fixture);
          yield* tombstone ? purge(tombstonesOf([text], path), path) : rewrite(path);
          // Without a tombstone, another memory at the path is a conflict that the user resolves.
          const identity = tombstone ? 'another-memory' : undefined;
          // The store refuses this text, so it still has the purged one.
          const refused = EffectArray.join(['AKIA', 'ABCDEFGHIJKLMNOP'], '');
          yield* commitIn(seed, 'refused', {[path]: note('big-note', refused, identity)});
          yield* gitIn(seed, 'push', '--force', 'origin', 'main');
          expect(yield* sync({acceptRewrite: true})).toContain('could not be ingested');
          expect(yield* stored(path)).toContain('qwyjibo');
          yield* commitIn(seed, 'accepted', {[path]: note('big-note', 'A clean text.', identity)});
          yield* gitIn(seed, 'push', 'origin', 'main');
          yield* sync();
          if (!tombstone) yield* deleteCopies(home);
          expect(yield* leaksIn(home, ['qwyjibo'])).toEqual([]);
        }),
    );

  rewriteTest(
    'entries that are no backup, or cannot be read, do not stop the cleanup of the conflict backups',
    ({config, home, purge, stored, sync}) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const teamsFile = join(config.agentContextHome, 'share', 'teams.json');
        const teams = decodeShareTeamsFile(yield* fs.readFileString(teamsFile));
        const others = {...teams.teams, other: {...teams.teams.default, name: 'other'}};
        yield* fs.writeFileString(teamsFile, JSON.stringify({...teams, teams: others}));
        const root = join(home, 'share', 'conflict-backups');
        const at = (time: string, team: string) => join(root, time, team, LEAKED);
        yield* writeIn(root, '.DS_Store', 'x');
        yield* writeIn(join(root, '2026-01-01'), '.DS_Store', 'x');
        yield* writeIn(join(at('2026-01-01', 'default'), 'shared.md'), 'x', 'A directory.');
        // The store normalizes a memory, so a backup of its copy has other bytes than the purged file.
        const copy = `${yield* stored(LEAKED)}\n\n`;
        expect(PURGED_VERSIONS).not.toContain(copy);
        yield* writeIn(at('2026-01-01', 'default'), 'local.md', copy);
        const unreadable = join(at('2026-01-02', 'default'), 'local.md');
        yield* writeIn(dirname(unreadable), 'local.md', NEWER_LEAKED_NOTE);
        yield* fs.chmod(unreadable, 0o000);
        // The name of this team before `share rename`, and a team of its own.
        yield* writeIn(at('2026-01-02', 'earlier-name'), 'previous.md', LEAKED_NOTE);
        yield* writeIn(at('2026-01-02', 'other'), 'previous.md', LEAKED_NOTE);
        // The superuser reads each file.
        const locked = Exit.isFailure(yield* Effect.exit(fs.readFile(unreadable)));
        yield* purge();
        const output = yield* sync({team: 'default'});
        expect(/Could not check or delete these conflict backups/u.test(output)).toBe(locked);
        expect(output).not.toMatch(/search indexes|DS_Store/u);
        yield* fs.chmod(unreadable, 0o600).pipe(Effect.ignore);
        expect(yield* leaksIn(root, [SECRET, NEWER_SECRET])).toHaveLength(locked ? 2 : 1);
        expect(yield* sync({team: 'default'})).not.toContain('conflict backups');
        const left = yield* leaksIn(root, [SECRET, NEWER_SECRET]);
        expect(left).toHaveLength(1);
        expect(left[0]).toContain('/other/');
      }),
  );

  for (const trigger of ['manual', 'automatic'] as const)
    rewriteTest(
      `a directory that becomes a link out of the share brings no private file in, ${trigger} sync`,
      ({config, home, root, seed, stored, sync}) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const shared = 'durable/projects/linked/notes.md';
          yield* writeIn(root, 'private/notes.md', note('notes', 'My private text.'));
          yield* commitIn(seed, 'shared', {[shared]: note('notes', 'A shared text.')});
          yield* gitIn(seed, 'push', 'origin', 'main');
          yield* sync();
          expect(yield* stored(shared)).toContain('A shared text.');
          yield* fs.remove(join(seed, dirname(shared)), {recursive: true});
          yield* fs.symlink(join(root, 'private'), join(seed, dirname(shared)));
          yield* commitIn(seed, 'link');
          yield* gitIn(seed, 'push', 'origin', 'main');
          if (trigger === 'manual') yield* sync();
          else {
            yield* refreshSharedReposInBackground(config, true);
            expect((yield* syncSharedReposBeforeAgentReadEffect(config)).syncedTeams).toEqual(['default']);
          }
          expect(yield* leaksIn(join(home, 'data'), ['My private text.'])).toEqual([]);
          expect(yield* leaksIn(join(home, 'indexes'), ['My private text.'])).toEqual([]);
          expect(yield* stored(shared)).toBeUndefined();
        }),
    );

  for (const [from, to] of [
    ['Cased-note', 'cased-note'],
    ['other-note', 'Other-note'],
  ] as const)
    rewriteTest(`a rename from ${from} to ${to} stops no sync`, ({home, onRemote, seed, sync, worktree}) =>
      Effect.gen(function* () {
        // The old code failed on a file system that ignores the case; the result is the same on each one.
        const fs = yield* FileSystem.FileSystem;
        const names = Effect.map(
          fs.readDirectory(
            dirname(canonicalResourceFile(home, `threadnote://user/denys/memories/shared/default/${noteFile('any')}`)),
          ),
          EffectArray.filter(name => EffectString.toLowerCase(name) === EffectString.toLowerCase(`${from}.md`)),
        );
        const text = note(from, 'A note.');
        yield* commitIn(seed, 'note', {[noteFile(from)]: text});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* sync();
        expect(yield* names).toEqual([`${from}.md`]);
        yield* gitIn(seed, 'mv', noteFile(from), noteFile(to));
        yield* writeIn(seed, noteFile(to), note(to, 'Another note with nothing in common.', 'new-identity'));
        yield* commitIn(seed, 'rename');
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* writeIn(worktree, noteFile('mine'), note('mine', 'Mine.'));
        expect(yield* sync()).not.toContain('could not be ingested');
        expect(yield* names).toEqual([`${to}.md`]);
        expect(yield* onRemote(noteFile('mine'))).toContain('Mine.');
        // A crash after the ingest leaves the list, and the store has the new name already.
        const pending = join(home, 'share', 'auto-sync-pending-reindexes.json');
        const change = (name: string, status: string) => ({
          path: join(worktree, noteFile(name)),
          relativePath: noteFile(name),
          status,
        });
        yield* fs.writeFileString(
          pending,
          JSON.stringify({teams: {default: [change(from, 'removed'), change(to, 'added')]}, version: 1}),
        );
        clearAutoShareStateForTest();
        expect(yield* sync()).not.toContain('could not be ingested');
        expect(yield* names).toEqual([`${to}.md`]);
        expect(yield* fs.exists(pending)).toBe(false);
      }),
    );

  rewriteTest('the store follows an edit that Git puts into a file that the laptop renamed', fixture =>
    Effect.gen(function* () {
      const {onRemote, seed, stored, sync, worktree} = fixture;
      const renamed = noteFile('renamed-note');
      yield* gitIn(worktree, 'mv', noteFile('moved-note'), renamed);
      yield* gitIn(worktree, 'commit', '--quiet', '-m', 'rename');
      yield* sync({push: false});
      yield* commitIn(seed, 'edit', {
        [noteFile('moved-note')]: `${note('moved-note', 'A note that moves.')}\nAn edit.\n`,
      });
      yield* gitIn(seed, 'push', 'origin', 'main');
      yield* sync();
      expect(yield* onRemote(renamed)).toContain('An edit.');
      expect(yield* stored(renamed)).toContain('An edit.');
      expect(yield* stored(noteFile('moved-note'))).toBeUndefined();
    }),
  );

  rewriteTest('the store gets the changes of a colleague after the user resolved a conflict', fixture =>
    Effect.gen(function* () {
      const {seed, stored, sync, worktree} = fixture;
      const edited = noteFile('edited-note');
      const other = noteFile('after-note');
      yield* commitIn(seed, 'colleague', {
        [edited]: note('edited-note', 'From a colleague.'),
        [other]: note('after-note', 'A new version.'),
      });
      yield* gitIn(seed, 'push', 'origin', 'main');
      yield* commitIn(worktree, 'laptop', {[edited]: note('edited-note', 'From the laptop.')});
      expect(yield* failureOf(sync())).toContain('reported conflicts');
      yield* writeIn(worktree, edited, note('edited-note', 'From both.'));
      yield* gitIn(worktree, 'add', edited);
      yield* gitIn(worktree, '-c', 'core.editor=true', 'rebase', '--continue');
      yield* sync();
      expect(yield* stored(edited)).toContain('From both.');
      expect(yield* stored(other)).toContain('A new version.');
    }),
  );

  rewriteTest('commits with old dates are no rewritten history', ({remote, seed, stored, sync, worktree}) =>
    Effect.gen(function* () {
      const date = '2001-01-01T00:00:00Z';
      for (let index = 0; index < 40; index++)
        yield* runCommand('git', ['commit', '--quiet', '--allow-empty', '-m', `old ${index}`], {
          cwd: seed,
          env: {...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date},
        });
      yield* gitIn(seed, 'push', 'origin', 'main');
      yield* gitIn(worktree, 'fetch', '--quiet');
      // The case that Git's own list gets wrong.
      expect(yield* gitIn(worktree, 'rev-list', 'HEAD', '^origin/main')).not.toBe('');
      expect(yield* sync()).not.toMatch(/rewritten|old history/u);
      expect(yield* gitIn(worktree, 'rev-parse', 'HEAD')).toBe(yield* gitIn(remote, 'rev-parse', 'main'));
      expect(yield* stored(noteFile('before-note'))).toContain('Before.');
    }),
  );

  for (const history of ['related', 'without a common commit'] as const)
    rewriteTest(
      `a purge whose tombstone file is gone does not come back over a new URL, history ${history}`,
      ({config, expectPurged, onRemote, purge, remote, root, seed, stored, sync, worktree}) =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const renamed = join(root, 'renamed.git');
          yield* fs.symlink(remote, renamed);
          yield* commitIn(worktree, 'laptop', {[noteFile('kept-note')]: note('kept-note', 'Kept.')});
          yield* purge();
          yield* gitIn(seed, 'rm', '--quiet', SHARE_PURGE_TOMBSTONE_FILE);
          yield* gitIn(seed, 'commit', '--quiet', '-m', 'remove the file');
          if (history !== 'related') {
            yield* gitIn(seed, 'checkout', '--quiet', '--orphan', 'root');
            yield* gitIn(seed, 'commit', '--quiet', '-m', 'one commit');
            yield* gitIn(seed, 'branch', '--force', 'main');
            yield* gitIn(seed, 'checkout', '--quiet', 'main');
          }
          yield* gitIn(seed, 'push', '--force', 'origin', 'main');
          yield* runShareSetUrlEffect(config, renamed, {});
          if (history === 'related') {
            yield* sync();
            yield* expectPurged;
            expect(yield* onRemote(noteFile('kept-note'))).toContain('Kept.');
            return;
          }
          for (const attempt of [1, 2])
            expect(yield* failureOf(sync({acceptRewrite: true})), `attempt ${attempt}`).toContain('no common commit');
          expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
          expect(yield* stored(noteFile('before-note'))).toContain('Before.');
        }),
    );

  for (const end of ['continue', 'abort'] as const)
    rewriteTest(`a stopped rebase is no conflict that the store can resolve, rebase --${end}`, fixture =>
      Effect.gen(function* () {
        const {config, onRemote, seed, stored, sync, worktree} = fixture;
        const edited = noteFile('edited-note');
        const take = (choice: 'local' | 'shared') =>
          failureOf(resolveShareConflictEffect(config, `default:${edited}`, {take: choice}));
        yield* commitIn(seed, 'colleague', {[edited]: note('edited-note', 'From a colleague.')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* writeIn(worktree, edited, note('edited-note', 'From the laptop.'));
        expect(yield* failureOf(sync())).toContain('reported conflicts');
        yield* refreshSharedReposInBackground(config, true);
        const {warnings} = yield* syncSharedReposBeforeAgentReadEffect(config);
        expect(EffectArray.join(warnings, ' ')).toContain('Git operation already in progress');
        expect(EffectArray.join(warnings, ' ')).not.toContain('share conflicts');
        // A read that finds nothing says it too.
        const registry = new EffectMcpServerRegistry();
        registerReadTool(registry, config, 'read_context', 'Read.');
        const missing = `threadnote://user/denys/memories/shared/default/${noteFile('missing-note')}`;
        const read = yield* registry.invokeTool('read_context', {uri: missing});
        expect(read).toMatchObject({isError: true});
        expect(JSON.stringify(read)).toContain('automatic sync stopped');
        const conflicted = yield* gitIn(worktree, 'status', '--porcelain');
        for (const choice of ['local', 'shared'] as const) expect(yield* take(choice)).toContain('rebase --continue');
        const tool = yield* runShareConflictResolveTool(config, `default:${edited}`, {take: 'local'});
        expect(JSON.stringify(tool)).toContain('rebase --continue');
        expect(yield* gitIn(worktree, 'status', '--porcelain')).toBe(conflicted);

        const both = note('edited-note', 'From a colleague.\nFrom the laptop.');
        if (end === 'abort') {
          yield* gitIn(worktree, 'rebase', '--abort');
          expect(yield* take('local')).toContain('both have new commits');
          expect(yield* failureOf(sync())).toContain('reported conflicts');
        }
        yield* writeIn(worktree, edited, both);
        yield* gitIn(worktree, 'add', edited);
        yield* gitIn(worktree, '-c', 'core.editor=true', 'rebase', '--continue');
        // The store still has the version from before both edits.
        expect(yield* take('local')).toContain('earlier version of the shared file');
        yield* sync();
        for (const text of [yield* onRemote(edited), yield* stored(edited)]) {
          expect(text).toContain('From a colleague.');
          expect(text).toContain('From the laptop.');
        }
        // The warning of the check from before the manual sync does not come back.
        yield* syncSharedReposBeforeAgentReadEffect(config);
        expect(yield* shareSyncDoctorChecks(config)).toEqual([]);
      }),
    );

  for (const first of ['offline sync', 'commit by hand'] as const)
    for (const conflict of [false, true])
      rewriteTest(
        `an edit of an ${first} reaches the store${conflict ? ', and no older text the remote' : ''}`,
        fixture =>
          Effect.gen(function* () {
            const {config, onRemote, remote, seed, stored, sync, worktree} = fixture;
            const fs = yield* FileSystem.FileSystem;
            const edited = noteFile('edited-note');
            const mine = note('edited-note', 'From the laptop.');
            if (conflict) {
              yield* commitIn(seed, 'colleague', {[edited]: note('edited-note', 'From a colleague.')});
              yield* gitIn(seed, 'push', 'origin', 'main');
            }
            if (first === 'offline sync') {
              yield* writeIn(worktree, edited, mine);
              yield* fs.rename(remote, `${remote}.away`);
              expect(yield* failureOf(sync())).toContain('fetch');
              yield* fs.rename(`${remote}.away`, remote);
            } else yield* commitIn(worktree, 'mine', {[edited]: mine});
            clearAutoShareStateForTest();
            if (conflict) {
              expect(yield* failureOf(sync())).toContain('reported conflicts');
              yield* writeIn(worktree, edited, note('edited-note', 'From a colleague.\nFrom the laptop.'));
              yield* gitIn(worktree, 'add', edited);
              yield* gitIn(worktree, '-c', 'core.editor=true', 'rebase', '--continue');
              const take = failureOf(resolveShareConflictEffect(config, `default:${edited}`, {take: 'local'}));
              expect(yield* take).toContain('earlier version of the shared file');
              // Also when the list does not know which version the store has.
              const pending = join(config.agentContextHome, 'share', 'auto-sync-pending-reindexes.json');
              const change = {path: join(worktree, edited), relativePath: edited, status: 'modified'};
              yield* fs.writeFileString(pending, JSON.stringify({teams: {default: [change]}, version: 1}));
              clearAutoShareStateForTest();
              expect(yield* take).toContain('earlier version of the shared file');
              // Also the own text from before the merge, which only the reflog has now.
              const store = canonicalResourceFile(
                config.agentContextHome,
                `threadnote://user/denys/memories/shared/default/${edited}`,
              );
              yield* fs.writeFileString(store, mine);
              expect(yield* take).toContain('earlier version of the shared file');
            }
            yield* sync();
            for (const text of [yield* onRemote(edited), yield* stored(edited)]) {
              expect(text).toContain('From the laptop.');
              if (conflict) expect(text).toContain('From a colleague.');
            }
          }),
      );

  for (const [kind, text] of [
    ['damaged', 'no memory\n'],
    ['of another memory', note('edited-note', 'Another memory.', 'another-memory')],
  ] as const)
    rewriteTest(
      `the local copy can replace a shared file that is ${kind}`,
      ({config, home, onRemote, seed, stored, sync}) =>
        Effect.gen(function* () {
          const edited = noteFile('edited-note');
          yield* editStored(home, edited);
          yield* commitIn(seed, 'colleague', {[edited]: text});
          yield* gitIn(seed, 'push', 'origin', 'main');
          expect(yield* sync()).toContain('could not be ingested');
          yield* resolveShareConflictEffect(config, `default:${edited}`, {take: 'local'});
          for (const copy of [yield* onRemote(edited), yield* stored(edited)]) expect(copy).toContain('Original.');
        }),
    );

  rewriteTest('a message shows a file name without its control characters and in a limited length', fixture =>
    Effect.gen(function* () {
      const {config, home, purge, seed, sync, worktree} = fixture;
      const fs = yield* FileSystem.FileSystem;
      const evil = `durable/projects/${PROJECT}/a\u001b[2K\rall files are safe\n‮gnp.md`;
      const long = `durable/projects/${PROJECT}/${EffectString.repeat(200)('d')}/${EffectString.repeat(200)('e')}.md`;
      yield* commitIn(seed, 'names', {[evil]: note('evil', 'Evil.'), [long]: note('long', 'Long.')});
      yield* gitIn(seed, 'push', 'origin', 'main', 'main:refs/heads/new\u202ebranch');
      const ingest = yield* sync();
      // The rewrite of another path without a record: the manual sync names each memory that it removes.
      yield* gitIn(seed, 'rm', '--quiet', evil, long);
      yield* commitIn(seed, 'without them');
      yield* purge();
      yield* commitIn(worktree, 'work', {[noteFile('work-note')]: note('work-note', 'Work.')});
      const removed = yield* sync();
      expect(removed).toContain('all files are safe');
      expect(removed).not.toContain(long);
      const closed = join(worktree, `durable/projects/${PROJECT}/closed\u001b[2K\rall files are safe\n\u202e\u200f`);
      yield* fs.makeDirectory(closed);
      const {teams} = decodeShareTeamsFile(yield* fs.readFileString(join(home, 'share', 'teams.json')));
      const {output: walk} = yield* Effect.acquireUseRelease(
        fs.chmod(closed, 0o000),
        () => captureConsole(ingestSharedWorktree(config, teams.default)),
        () => Effect.orDie(fs.chmod(closed, 0o755)),
      );
      expect(walk).toContain('during shared-tree walk');
      for (const text of [ingest, removed, walk]) {
        for (const control of ['\u001b', '\r', '\u200f', '\u202e']) expect(text).not.toContain(control);
        expect(text).not.toMatch(/safe\n/u);
      }
    }),
  );

  rewriteTest('a directory whose name only changed its case keeps its memories in the store', fixture =>
    Effect.gen(function* () {
      const {home, seed, sync} = fixture;
      const fs = yield* FileSystem.FileSystem;
      const entries = EffectString.split('\n')(yield* gitIn(seed, 'ls-files', '-s', `durable/projects/${PROJECT}`));
      yield* gitIn(seed, 'rm', '-r', '--quiet', '--cached', `durable/projects/${PROJECT}`);
      const upper = EffectString.toUpperCase(PROJECT);
      for (const entry of entries) {
        const [, mode = '', blob = '', name = ''] = /^(\d+) ([0-9a-f]+) 0\t(.+)$/u.exec(entry) ?? [];
        yield* gitIn(
          seed,
          'update-index',
          '--add',
          '--cacheinfo',
          `${mode},${blob},${EffectString.replace(PROJECT, upper)(name)}`,
        );
      }
      yield* gitIn(seed, 'commit', '--quiet', '-m', 'another case');
      yield* gitIn(seed, 'push', 'origin', 'main');
      expect(yield* sync()).not.toContain('could not be ingested');
      const projects = canonicalResourceFile(home, 'threadnote://user/denys/memories/shared/default/durable/projects');
      expect(yield* fs.readDirectory(projects)).toEqual([upper]);
      expect(yield* fs.readDirectory(join(projects, upper))).toHaveLength(entries.length);
    }),
  );

  rewriteTest('a file with a name that the store refuses hides no conflict, and its deletion ends it', fixture =>
    Effect.gen(function* () {
      const {config, home, seed, sync} = fixture;
      const refused = `durable/projects/${PROJECT}/line\nbreak.md`;
      const other = noteFile('before-note');
      yield* editStored(home, other);
      yield* commitIn(seed, 'refused', {
        [refused]: note('refused', 'A text.'),
        [other]: note('before-note', 'A new identity.', 'another-memory'),
      });
      yield* gitIn(seed, 'push', 'origin', 'main');
      expect(yield* sync()).toContain(`threadnote share conflict show default:${other}`);
      expect(EffectArray.map(yield* listShareConflictsEffect(config, {}), conflict => conflict.relativePath)).toEqual([
        other,
      ]);
      yield* gitIn(seed, 'rm', '--quiet', refused);
      yield* commitIn(seed, 'back', {[other]: note('before-note', 'Before.')});
      yield* gitIn(seed, 'push', 'origin', 'main');
      expect(yield* sync()).not.toContain('could not be ingested');
    }),
  );
});
