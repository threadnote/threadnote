import {Array as EffectArray, Effect, FileSystem} from 'effect';
import * as EffectString from 'effect/String';
import {basename, dirname, join} from '@threadnote/testing/node-path';
import {describe, expect} from 'vitest';
import {
  runShareInit as runShareInitEffect,
  runSharePublish as runSharePublishEffect,
  runShareUnpublish as runShareUnpublishEffect,
} from '@threadnote/threadnote/effect/share';
import {readMemoryWithRelocations} from '@threadnote/memory/relocation';
import {writeDurableMemory} from '@threadnote/threadnote/mcp/server/memory';
import {runRemember} from '@threadnote/threadnote/memory/index';
import {runShareRename} from '@threadnote/threadnote/share/admin';
import {runSharePublishTool} from '@threadnote/threadnote/mcp/server/share';
import {SHARE_PURGE_TOMBSTONE_FILE} from '@threadnote/threadnote/share/purge_tombstone';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {EffectMcpServerRegistry} from '@threadnote/threadnote/effect/ai/mcp';
import {registerReadTool} from '@threadnote/threadnote/mcp/server/recall';
import {syncSharedReposBeforeAgentRead} from '@threadnote/threadnote/share/index';
import {
  readShareReport,
  recordShareSyncNotices,
  reportKey,
  shareSyncDoctorChecks,
  shareSyncNoticesForCli,
  shareSyncNoticesForSession,
} from '@threadnote/threadnote/share/sync_notices';
import {
  canonicalResourceFile,
  commitIn,
  failureOf,
  note,
  noteFile,
  rewriteTest,
  runPrinted,
  tombstonesOf,
  withEnvironment,
  writeIn,
} from '../helpers/share-sync.js';
import {gitIn} from '../helpers/team-memory-server.js';

const EDITED = noteFile('edited-note');
/** A memory with the header times that each edit changes. */
const edit = (hour: number, first: string, last: string) =>
  EffectString.replace(
    'memory_id:',
    `timestamp: 2026-01-01T0${hour}:00:00.000Z\nupdated_at: 2026-01-01T0${hour}:00:00.000Z\nmemory_id:`,
  )(note('edited-note', `${first}\n\nOne.\n\nTwo.\n\nThree.\n\n${last}\nupdated_at: a line of the text ${last}`));

const PERSONAL = 'threadnote://user/denys/memories/durable/projects/mobile-app/mine.md';
const writePersonal = (home: string) => {
  const file = canonicalResourceFile(home, PERSONAL);
  return Effect.as(writeIn(dirname(file), basename(file), note('mine', 'Mine.')), file);
};

describe('two people change the same shared memory', () => {
  rewriteTest('an agent read shows one notice at a time', ({config}) =>
    Effect.gen(function* () {
      yield* recordShareSyncNotices(
        config,
        new Map([
          ['default', 'The sync stopped.'],
          [reportKey('default', 'replaced'), '~/copies'],
        ]),
      );
      expect(yield* shareSyncNoticesForSession(config)).toEqual([expect.stringContaining('sync stopped')]);
      expect(yield* shareSyncNoticesForSession(config)).toEqual([expect.stringContaining('Copies: ~/copies')]);
      expect(yield* shareSyncNoticesForSession(config)).toEqual([]);
    }),
  );

  for (const mine of [2, 3])
    rewriteTest(
      `edits of different parts merge without a person, and the later time stays, laptop at ${mine}`,
      fixture =>
        Effect.gen(function* () {
          const {onRemote, seed, stored, sync, worktree} = fixture;
          yield* commitIn(seed, 'base', {[EDITED]: edit(1, 'First.', 'Last.')});
          yield* gitIn(seed, 'push', 'origin', 'main');
          yield* sync();
          yield* commitIn(seed, 'colleague', {[EDITED]: edit(5 - mine, 'First, by a colleague.', 'Last.')});
          yield* gitIn(seed, 'push', 'origin', 'main');
          // Two local commits: each one stops the rebase.
          yield* commitIn(worktree, 'laptop', {[EDITED]: edit(0, 'First.', 'Last, by me.')});
          yield* writeIn(worktree, EDITED, edit(mine, 'First.', 'Last, by the laptop.'));
          yield* withEnvironment('GIT_EDITOR', 'false', sync());
          const merged = edit(3, 'First, by a colleague.', 'Last, by the laptop.');
          expect(yield* onRemote(EDITED)).toBe(EffectString.trim(merged));
          expect(yield* (yield* FileSystem.FileSystem).readFileString(join(worktree, EDITED))).toBe(merged);
          expect(yield* stored(EDITED)).toContain('First, by a colleague.');
          expect(yield* stored(EDITED)).toContain('Last, by the laptop.');
        }),
    );

  rewriteTest('edits of the same text stop with steps that work, and no conflict marker reaches the team', fixture =>
    Effect.gen(function* () {
      const {config, home, onRemote, root, seed, stored, sync, worktree} = fixture;
      yield* commitIn(seed, 'colleague', {[EDITED]: edit(2, 'First.', 'By a colleague.')});
      yield* gitIn(seed, 'push', 'origin', 'main');
      yield* writeIn(worktree, EDITED, edit(3, 'First.', 'By the laptop.'));
      const steps = yield* failureOf(sync());
      expect(steps).toContain(EDITED);
      // Somebody runs the steps without a change of the file.
      expect(yield* runPrinted(root, EffectString.split('To go back')(steps)[0], '', '')).toHaveLength(2);
      expect(yield* onRemote(EDITED)).toContain('By a colleague.');
      yield* writePersonal(home);
      for (const refused of [yield* failureOf(sync()), yield* failureOf(runSharePublishEffect(config, PERSONAL, {}))])
        expect(refused).toMatch(new RegExp(`${EDITED}.*conflict markers`, 'u'));
      expect(yield* onRemote(EDITED)).not.toContain('<<<<<<<');
      expect(yield* stored(EDITED)).not.toContain('<<<<<<<');
      yield* writeIn(worktree, EDITED, edit(3, 'First.', 'By both.'));
      yield* sync();
      for (const text of [yield* onRemote(EDITED), yield* stored(EDITED)]) expect(text).toContain('By both.');
    }),
  );

  for (const surface of ['command', 'agent tool'] as const)
    rewriteTest(`a publish by ${surface} follows newer commits of the remote`, fixture =>
      Effect.gen(function* () {
        const {config, home, onRemote, seed, stored} = fixture;
        const file = yield* writePersonal(home);
        yield* commitIn(seed, 'colleague', {[EDITED]: edit(2, 'First.', 'By a colleague.')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        const published =
          surface === 'command'
            ? (yield* captureConsole(runSharePublishEffect(config, PERSONAL, {}))).output
            : JSON.stringify(yield* runSharePublishTool(config, PERSONAL, {}));
        expect(published).toContain(`Published ${PERSONAL}`);
        expect(yield* onRemote(noteFile('mine'))).toContain('Mine.');
        expect(yield* stored(noteFile('mine'))).toContain('Mine.');
        expect(yield* stored(EDITED)).toContain('By a colleague.');
        expect(yield* (yield* FileSystem.FileSystem).exists(file)).toBe(false);
      }),
    );

  for (const surface of ['command', 'agent tool'] as const)
    rewriteTest(`a replace by ${surface} follows newer commits of the remote and keeps both edits`, fixture =>
      Effect.gen(function* () {
        const {config, onRemote, seed, stored, sync} = fixture;
        const uri = `threadnote://user/denys/memories/shared/default/${EDITED}`;
        const body = (text: string) => EffectArray.join(EffectString.split('\n\n')(text).slice(1), '\n\n');
        yield* commitIn(seed, 'base', {[EDITED]: edit(1, 'First.', 'Last.')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* sync();
        yield* commitIn(seed, 'colleague', {[EDITED]: edit(2, 'First, by a colleague.', 'Last.')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        const text = body(edit(3, 'First.', 'Last, by me.'));
        const output =
          surface === 'command'
            ? (yield* captureConsole(runRemember(config, {kind: 'durable', replace: uri, text}))).output
            : JSON.stringify(
                yield* writeDurableMemory(config, {
                  bodyText: text,
                  metadata: {
                    kind: 'durable',
                    project: 'mobile-app',
                    sourceAgentClient: 'claude',
                    status: 'active',
                    timestamp: '2026-01-01T03:00:00.000Z',
                    topic: 'edited-note',
                  },
                  replaceUri: uri,
                }),
              );
        expect(output).toContain(`Updated shared memory: ${uri}`);
        expect(output).not.toContain('"isError":true');
        // The merged edit is not known here, so the result has no hash for another replace.
        expect(output).toContain('Read it again before you replace it.');
        expect(output).not.toContain('contentHash');
        for (const saved of [yield* onRemote(EDITED), yield* stored(EDITED)]) {
          expect(saved).toContain('First, by a colleague.');
          expect(saved).toContain('Last, by me.');
        }
      }),
    );

  rewriteTest('an unpublish follows newer commits of the remote', fixture =>
    Effect.gen(function* () {
      const {config, home, onRemote, seed, stored} = fixture;
      const file = yield* writePersonal(home);
      yield* runSharePublishEffect(config, PERSONAL, {});
      yield* gitIn(seed, 'pull', '--quiet', '--rebase', 'origin', 'main');
      yield* commitIn(seed, 'colleague', {[EDITED]: edit(2, 'First.', 'By a colleague.')});
      yield* gitIn(seed, 'push', 'origin', 'main');
      const uri = `threadnote://user/denys/memories/shared/default/${noteFile('mine')}`;
      expect((yield* captureConsole(runShareUnpublishEffect(config, uri, {}))).output).toContain(`Unpublished ${uri}`);
      expect(yield* failureOf(onRemote(noteFile('mine')))).not.toBe('no failure');
      expect(yield* stored(noteFile('mine'))).toBeUndefined();
      // The old address leads to the personal memory, as after each unpublish.
      expect(JSON.stringify(yield* readMemoryWithRelocations(config, uri))).toContain('Mine.');
      expect(yield* stored(EDITED)).toContain('By a colleague.');
      expect(yield* (yield* FileSystem.FileSystem).readFileString(file)).toContain('Mine.');
    }),
  );

  rewriteTest(
    'an automatic sync copies a hand edit before Git replaces it, and names the folder until a manual sync',
    fixture =>
      Effect.gen(function* () {
        const {config, onRemote, seed, sync, worktree} = fixture;
        const fs = yield* FileSystem.FileSystem;
        const other = noteFile('after-note');
        const text = edit(3, 'First.', 'Typed in an editor.');
        yield* commitIn(seed, 'colleague', {[other]: note('after-note', 'News.')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* writeIn(worktree, EDITED, text);
        // Only another mode: Git lists the file each time, and there is no edit to keep.
        yield* fs.chmod(join(worktree, other), 0o755);
        yield* syncSharedReposBeforeAgentRead(config, undefined, {alwaysFetch: true});
        const folders = yield* readShareReport(config, 'default', 'replaced');
        expect(folders).toHaveLength(1);
        const [folder = ''] = folders;
        expect(yield* fs.readFileString(join(folder, EDITED, 'previous.md'))).toBe(text);
        expect(yield* fs.exists(join(folder, other))).toBe(false);
        expect(yield* onRemote(EDITED)).not.toContain('Typed');
        const registry = new EffectMcpServerRegistry();
        registerReadTool(registry, config, 'read_context', 'Read.');
        const uri = `threadnote://user/denys/memories/shared/default/${EDITED}`;
        const read = Effect.map(registry.invokeTool('read_context', {uri}), JSON.stringify);
        // The read cuts the long path of the test home.
        expect(yield* read).toContain(`Copies: ${EffectString.slice(0, 80)(folder)}`);
        expect(yield* read).not.toContain('Copies:');
        expect(yield* shareSyncNoticesForCli(config)).toEqual([expect.stringContaining(folder)]);
        yield* runShareRename(config, {team: 'default', to: 'renamed'});
        expect(yield* readShareReport(config, 'renamed', 'replaced')).toEqual(folders);
        yield* runShareRename(config, {team: 'renamed', to: 'default'});
        // A good automatic sync without an edit keeps the notice, and makes no other copy.
        yield* commitIn(seed, 'colleague', {[other]: note('after-note', 'More news.')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* syncSharedReposBeforeAgentRead(config, undefined, {alwaysFetch: true});
        expect(yield* readShareReport(config, 'default', 'replaced')).toEqual(folders);
        expect(yield* shareSyncDoctorChecks(config)).toMatchObject([{status: 'warn'}]);
        expect(yield* sync()).toContain(folder);
        expect(yield* shareSyncDoctorChecks(config)).toEqual([]);
      }),
  );

  rewriteTest('no write starts while a merge is open, and each one gives the steps of the sync', fixture =>
    Effect.gen(function* () {
      const {config, home, seed, stored, sync, worktree} = fixture;
      const fs = yield* FileSystem.FileSystem;
      yield* commitIn(seed, 'colleague', {[EDITED]: edit(2, 'First.', 'By a colleague.')});
      yield* gitIn(seed, 'push', 'origin', 'main');
      yield* commitIn(worktree, 'laptop', {[EDITED]: edit(3, 'First.', 'By the laptop.')});
      expect(yield* failureOf(sync())).toContain('the rebase is open');
      const file = yield* writePersonal(home);
      const other = noteFile('after-note');
      const uri = `threadnote://user/denys/memories/shared/default/${other}`;
      const before = [yield* gitIn(worktree, 'rev-parse', 'HEAD'), yield* gitIn(worktree, 'status', '--porcelain')];
      for (const write of [
        runSharePublishEffect(config, PERSONAL, {}),
        runRemember(config, {kind: 'durable', replace: uri, text: 'Another text.'}),
        runShareUnpublishEffect(config, uri, {}),
        runShareUnpublishEffect(config, uri, {dryRun: true, push: false}),
      ]) {
        const refused = yield* failureOf(write);
        expect(refused).toContain('has an unfinished Git operation');
        expect(refused).toContain(EDITED);
        expect(refused).toContain('rebase --continue');
      }
      expect([yield* gitIn(worktree, 'rev-parse', 'HEAD'), yield* gitIn(worktree, 'status', '--porcelain')]).toEqual(
        before,
      );
      expect(yield* stored(other)).toContain('After.');
      expect(yield* fs.exists(file)).toBe(true);
      expect(yield* fs.exists(canonicalResourceFile(home, `threadnote://user/denys/memories/${other}`))).toBe(false);
    }),
  );

  rewriteTest(
    'an open merge of the user gets steps that go back to a clone that syncs',
    ({config, onRemote, seed, sync, worktree}) =>
      Effect.gen(function* () {
        yield* commitIn(seed, 'base', {[EDITED]: edit(1, 'First.', 'Last.')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* sync();
        yield* commitIn(seed, 'colleague', {[EDITED]: edit(2, 'First.', 'By a colleague.')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* commitIn(worktree, 'laptop', {[EDITED]: edit(3, 'First, by the laptop.', 'Last.')});
        yield* gitIn(worktree, 'fetch', 'origin');
        expect(yield* failureOf(gitIn(worktree, 'merge', 'origin/main'))).not.toBe('no failure');
        const uri = `threadnote://user/denys/memories/shared/default/${EDITED}`;
        for (const command of [sync(), runShareUnpublishEffect(config, uri, {})]) {
          const refused = yield* failureOf(command);
          expect(refused).toContain(' merge --abort`');
          expect(refused).not.toContain('rebase');
        }
        yield* gitIn(worktree, 'merge', '--abort');
        yield* sync();
        expect(yield* onRemote(EDITED)).toContain('First, by the laptop.');
        expect(yield* onRemote(EDITED)).toContain('By a colleague.');
      }),
  );

  rewriteTest('an unpublish changes nothing when the team changed the memory, and works after a sync', fixture =>
    Effect.gen(function* () {
      const {config, home, onRemote, seed, sync, worktree} = fixture;
      const fs = yield* FileSystem.FileSystem;
      const uri = `threadnote://user/denys/memories/shared/default/${EDITED}`;
      const personal = canonicalResourceFile(home, `threadnote://user/denys/memories/${EDITED}`);
      yield* commitIn(seed, 'colleague', {[EDITED]: edit(2, 'First.', 'By a colleague.')});
      yield* gitIn(seed, 'push', 'origin', 'main');
      const head = yield* gitIn(worktree, 'rev-parse', 'HEAD');
      expect(yield* failureOf(runShareUnpublishEffect(config, uri, {}))).toContain(
        'Run `threadnote share sync --team default`, then unpublish it again',
      );
      expect(yield* gitIn(worktree, 'rev-parse', 'HEAD')).toBe(head);
      expect(yield* fs.exists(personal)).toBe(false);
      yield* sync();
      yield* runShareUnpublishEffect(config, uri, {});
      expect(yield* fs.readFileString(personal)).toContain('By a colleague.');
      expect(yield* failureOf(onRemote(EDITED))).not.toBe('no failure');
    }),
  );

  rewriteTest('an unpublish without the remote keeps the deletion for the next sync', fixture =>
    Effect.gen(function* () {
      const {config, home, onRemote, remote, stored, sync} = fixture;
      const fs = yield* FileSystem.FileSystem;
      const uri = `threadnote://user/denys/memories/shared/default/${EDITED}`;
      yield* fs.rename(remote, `${remote}-away`);
      const {output} = yield* captureConsole(
        Effect.map(failureOf(runShareUnpublishEffect(config, uri, {})), failure => {
          expect(failure).toContain('git push failed');
        }),
      );
      expect(output).toContain('cannot know if the team has a newer text');
      yield* fs.rename(`${remote}-away`, remote);
      yield* sync();
      expect(yield* failureOf(onRemote(EDITED))).not.toBe('no failure');
      expect(yield* stored(EDITED)).toBeUndefined();
      expect(
        yield* fs.readFileString(canonicalResourceFile(home, `threadnote://user/denys/memories/${EDITED}`)),
      ).toContain('Original.');
    }),
  );

  for (const [who, message] of [
    ['a colleague', `the team deleted ${EDITED} and you changed it`],
    ['the laptop', `you deleted ${EDITED} and the team changed it`],
  ] as const)
    rewriteTest(`the steps for a memory that ${who} deleted keep it deleted`, fixture =>
      Effect.gen(function* () {
        const {onRemote, root, seed, stored, sync, worktree} = fixture;
        const [deletes, edits] = who === 'a colleague' ? [seed, worktree] : [worktree, seed];
        yield* gitIn(deletes, 'rm', '--quiet', EDITED);
        yield* commitIn(deletes, 'delete');
        yield* commitIn(edits, 'edit', {[EDITED]: edit(2, 'First.', 'A new end.')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        const steps = yield* failureOf(sync());
        expect(steps).toContain(message);
        yield* runPrinted(root, EffectString.split('To go back')(steps)[0], '', '');
        yield* sync();
        expect(yield* failureOf(onRemote(EDITED))).not.toBe('no failure');
        expect(yield* stored(EDITED)).toBeUndefined();
      }),
    );

  rewriteTest('a second init with the same address names the sync', ({config, remote}) =>
    Effect.gen(function* () {
      expect(yield* failureOf(runShareInitEffect(config, remote, {}))).toContain(
        'threadnote share sync --team default',
      );
      expect(yield* failureOf(runShareInitEffect(config, `${remote}-2`, {}))).toContain('Remove it first');
    }),
  );

  rewriteTest('a publish that cannot follow the remote keeps the personal copy and names the last step', fixture =>
    Effect.gen(function* () {
      const {config, home, seed, worktree} = fixture;
      const file = yield* writePersonal(home);
      yield* commitIn(seed, 'colleague', {[EDITED]: edit(2, 'First.', 'By a colleague.')});
      yield* gitIn(seed, 'push', 'origin', 'main');
      yield* commitIn(worktree, 'laptop', {[EDITED]: edit(3, 'First.', 'By the laptop.')});
      const failure = yield* failureOf(runSharePublishEffect(config, PERSONAL, {}));
      expect(failure).toContain('reported conflicts');
      expect(failure).toContain(`\`threadnote share publish ${PERSONAL}`);
      expect(yield* (yield* FileSystem.FileSystem).exists(file)).toBe(true);
    }),
  );

  for (const surface of ['command', 'agent tool'] as const)
    rewriteTest(`a publish by ${surface} does not bring back a memory that the team purged`, fixture =>
      Effect.gen(function* () {
        const {config, home, onRemote, seed} = fixture;
        const publish =
          surface === 'command'
            ? failureOf(runSharePublishEffect(config, PERSONAL, {}))
            : Effect.map(runSharePublishTool(config, PERSONAL, {}), result => JSON.stringify(result));
        yield* writePersonal(home);
        yield* runSharePublishEffect(config, PERSONAL, {});
        // The first publish reached the team, but the personal copy stayed.
        const file = yield* writePersonal(home);
        yield* gitIn(seed, 'pull', '--quiet', '--rebase', 'origin', 'main');
        yield* gitIn(seed, 'rm', '--quiet', noteFile('mine'));
        const purged = yield* gitIn(seed, 'show', `HEAD:${noteFile('mine')}`);
        yield* commitIn(seed, 'purge', {[SHARE_PURGE_TOMBSTONE_FILE]: tombstonesOf([`${purged}\n`], noteFile('mine'))});
        yield* gitIn(seed, 'push', 'origin', 'main');
        expect(yield* publish).toContain('The team purged this text, or deleted');
        // The clone knows the purge now.
        expect(yield* publish).toContain('The team purged this text');
        expect(yield* failureOf(onRemote(noteFile('mine')))).not.toBe('no failure');
        expect(yield* (yield* FileSystem.FileSystem).exists(file)).toBe(true);
      }),
    );
});
