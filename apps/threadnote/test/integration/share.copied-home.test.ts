import {join} from '@threadnote/testing/node-path';
import {userShell} from '@threadnote/platform/command';
import {sharedTeamsCheck} from '@threadnote/threadnote/lifecycle';
import {
  runSharePublish,
  runShareSync,
  runShareUnpublish,
  syncSharedReposBeforeAgentRead,
} from '@threadnote/threadnote/effect/share';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {runRemember} from '@threadnote/threadnote/memory/index';
import {runShareInit, runShareRemove, runShareSetUrl, runShareStatus} from '@threadnote/threadnote/share/admin';
import {SHARE_PURGE_TOMBSTONE_FILE} from '@threadnote/threadnote/share/purge_tombstone';
import {readTeamsFile} from '@threadnote/threadnote/share/core';
import {Effect, FileSystem, pipe} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect, vi} from 'vitest';
import {
  canonicalResourceFile,
  commitIn,
  failureOf,
  note,
  noteFile,
  rewriteTest,
  tombstonesOf,
  withEnvironment,
  writeIn,
} from '../helpers/share-sync.js';
import {gitIdentity, gitIn} from '../helpers/team-memory-server.js';
import {SECRET} from '../helpers/team-memory-purge.js';
import {PROJECT} from '../helpers/team-memory-writer.js';

const FILE = noteFile('before-note');
const URI = `threadnote://user/denys/memories/shared/default/${FILE}`;

describe('the clone of a shared team', () => {
  rewriteTest('stays the clone of its own home in a copied home', ({config, home, remote, root, worktree}) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* writeIn(
        join(home, 'share'),
        'auto-sync-pending-reindexes.json',
        JSON.stringify({
          teams: {
            default: [{path: join(worktree, FILE), relativePath: FILE, status: 'modified'}],
          },
          version: 1,
        }),
      );
      const copy = {...config, agentContextHome: join(root, 'copy')};
      yield* fs.copy(home, copy.agentContextHome);
      const copyWorktree = join(copy.agentContextHome, 'share', 'worktrees', 'default');
      const old = Effect.all({
        head: gitIn(worktree, 'rev-parse', 'HEAD'),
        status: gitIn(worktree, 'status', '--porcelain'),
        text: fs.readFileString(join(worktree, FILE)),
      });
      const before = yield* old;

      yield* runRemember(copy, {
        kind: 'durable',
        project: PROJECT,
        replace: URI,
        text: 'Changed in the copy.',
      });
      expect(yield* old).toEqual(before);
      expect(yield* gitIn(copyWorktree, 'status', '--porcelain')).toBe('');
      expect(yield* gitIn(copyWorktree, 'rev-parse', 'HEAD')).toBe(yield* gitIn(remote, 'rev-parse', 'main'));
      expect(yield* gitIn(copyWorktree, 'rev-parse', 'HEAD')).not.toBe(before.head);

      // A file that still waits for its import comes from the clone of this home too.
      yield* runShareSync(copy, {});
      expect(yield* fs.readFileString(canonicalResourceFile(copy.agentContextHome, URI))).toContain(
        'Changed in the copy.',
      );

      yield* runShareRemove(copy, {});
      expect(yield* fs.exists(copyWorktree)).toBe(false);
      expect(yield* fs.exists(join(copy.agentContextHome, 'share', 'conflict-backups'))).toBe(false);
      expect(yield* old).toEqual(before);
    }),
  );

  rewriteTest('moves with its home, and stays unchanged under another name of the home', ({config, home, root}) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const moved = join(root, 'moved');
      const pointer = join(moved, 'share', 'worktrees', 'default', '.git');
      yield* fs.rename(home, moved);
      yield* runShareSync({...config, agentContextHome: moved}, {});
      const adopted = yield* fs.readFileString(pointer);
      expect(adopted).toBe(`gitdir: ${join(moved, 'share', 'teams', 'default.gitdir')}\n`);
      const alias = join(root, 'alias');
      yield* fs.symlink(moved, alias);
      yield* runShareSync({...config, agentContextHome: alias}, {});
      expect(yield* fs.readFileString(pointer)).toBe(adopted);

      // A linked clone belongs to the other home.
      const linked = join(root, 'linked');
      yield* writeIn(join(linked, 'share'), 'teams.json', yield* fs.readFileString(join(moved, 'share', 'teams.json')));
      yield* fs.symlink(join(moved, 'share', 'worktrees'), join(linked, 'share', 'worktrees'));
      expect(yield* failureOf(runShareSync({...config, agentContextHome: linked}, {}))).toContain(
        'is behind a symbolic link to',
      );
      expect(yield* fs.readFileString(pointer)).toBe(adopted);
    }),
  );

  rewriteTest(
    'is initialized again when teams.json names a clone outside the home',
    ({config, home, remote, root, worktree}) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* runRemember(config, {
          kind: 'durable',
          project: PROJECT,
          text: 'A note to publish.',
          topic: 'to-publish',
        });
        const source = `threadnote://user/denys/memories/durable/projects/${PROJECT}/to-publish.md`;
        const teams = join(home, 'share', 'teams.json');
        const recorded = join(root, 'elsewhere');
        const gitdir = join(home, 'share', 'teams', 'default.gitdir');
        // The clone in the other place works, and it has a commit that is only there.
        yield* commitIn(worktree, 'local work', {[noteFile('local-note')]: note('local-note', 'Local.')});
        yield* fs.rename(worktree, recorded);
        yield* fs.rename(gitdir, `${recorded}.gitdir`);
        yield* fs.writeFileString(join(recorded, '.git'), `gitdir: ${recorded}.gitdir\n`);
        yield* gitIn(root, 'config', '--file', join(`${recorded}.gitdir`, 'config'), 'core.worktree', recorded);
        const oldClone = Effect.all({
          files: fs.readDirectory(recorded),
          log: gitIn(recorded, 'log', '--format=%H %s'),
          status: gitIn(recorded, 'status', '--porcelain'),
        });
        const old = yield* oldClone;
        expect(old.log).toContain('local work');
        // The store of this home has a team note that was not pushed.
        const unpushed = noteFile('local-note');
        const notes = canonicalResourceFile(home, 'threadnote://user/denys/memories/shared/default');
        yield* writeIn(notes, unpushed, note('local-note', 'Only in this home.'));
        const shell = userShell(process.platform);
        const share = `threadnote --home ${shell.quote(home)} share`;
        const missing = failureOf(runShareSync(config, {}));
        // The recorded clone is inside the home.
        expect(yield* missing).toContain(`${share} remove --team default\``);
        yield* fs.writeFileString(
          teams,
          pipe(
            yield* fs.readFileString(teams),
            EffectString.replace(JSON.stringify(worktree), JSON.stringify(recorded)),
            EffectString.replace(JSON.stringify(gitdir), JSON.stringify(`${recorded}.gitdir`)),
          ),
        );
        for (const command of [
          missing,
          failureOf(runShareStatus(config, {})),
          failureOf(runSharePublish(config, source, {})),
        ]) {
          const message = yield* command;
          expect(message).toContain(recorded);
          expect(message).toContain(`${share} remove --team default\``);
          expect(message).toContain(`${share} init ${shell.quote(remote)} --team default --set-default\``);
        }
        // The automatic check stores its warning, so it does not name steps that would show again after they are done.
        const {warnings} = yield* syncSharedReposBeforeAgentRead(config);
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).not.toContain('share remove');
        const text = yield* fs.readFileString(teams);
        const shown = (address: string) =>
          Effect.andThen(
            fs.writeFileString(teams, EffectString.replace(JSON.stringify(remote), JSON.stringify(address))(text)),
            failureOf(runShareStatus(config, {})),
          );
        const hidden = yield* shown('https://example-token@example.com/team.git');
        expect(hidden).toContain('share init <remote-url> --team');
        expect(hidden).not.toContain('example-token');
        for (const address of ['ssh://git@example.com/team.git', 'git@example.com:team.git'])
          expect(yield* shown(address)).toContain(address);
        yield* fs.writeFileString(teams, text);
        const {output} = yield* captureConsole(runShareRemove(config, {team: 'default'}));
        const [time = ''] = yield* fs.readDirectory(join(home, 'share', 'conflict-backups'));
        const copy = join('share', 'conflict-backups', time, 'default');
        expect(output).toContain(copy);
        expect(yield* fs.readFileString(join(home, copy, unpushed, 'local.md'))).toContain('Only in this home.');
        yield* runShareInit(config, remote, {setDefault: true, team: 'default'});
        yield* runShareStatus(config, {});
        yield* runShareSync(config, {});
        expect(yield* fs.exists(join(worktree, FILE))).toBe(true);
        expect(yield* oldClone).toEqual(old);
      }),
  );

  rewriteTest('gets steps that work when it is missing or damaged in its home', ({config, home, remote, root}) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const unpushed = noteFile('local-note');
      yield* commitIn(join(home, 'share', 'worktrees', 'default'), 'local work', {
        [unpushed]: note('local-note', 'Local.'),
      });
      const commit = yield* gitIn(join(home, 'share', 'worktrees', 'default'), 'rev-parse', 'HEAD');
      const gitdir = 'teams/default.gitdir';
      const object = `${gitdir}/objects/${EffectString.slice(0, 2)(commit)}/${EffectString.slice(2)(commit)}`;
      for (const [name, lost] of [
        ['missing', ['worktrees', 'teams']],
        ['no worktree', ['worktrees']],
        ['no Git folder', ['teams']],
        ['damaged', [`${gitdir}/objects`]],
        // As after a power loss.
        ['empty branch', [`${gitdir}/refs/heads/main`]],
        ['empty commit', [object]],
      ] as const) {
        const copy = {...config, agentContextHome: join(root, name)};
        const share = join(copy.agentContextHome, 'share');
        yield* fs.copy(home, copy.agentContextHome);
        yield* runShareStatus(copy, {});
        // Another repository above the clone is not the clone.
        yield* gitIn(root, 'init', '--quiet', copy.agentContextHome);
        for (const file of lost) yield* fs.remove(join(share, file), {recursive: true});
        if (EffectString.startsWith('empty')(name)) for (const file of lost) yield* writeIn(share, file, '');
        const message = yield* failureOf(runShareSync(copy, {}));
        for (const command of [runShareStatus(copy, {}), runShareUnpublish(copy, URI, {})])
          expect(yield* failureOf(command)).toContain('To make a new clone');
        expect(message).toContain(' --team default --set-default`');
        const keepFiles = EffectString.includes('--keep-files')(message);
        expect(keepFiles).toBe(name !== 'missing' && name !== 'no Git folder');
        yield* runShareRemove(copy, {keepFiles});
        if (keepFiles) {
          const [, folders = ''] = /Then move (.+) to another place/u.exec(message) ?? [];
          for (const [index, folder] of EffectString.split(' and ')(folders).entries())
            yield* fs.rename(folder, join(copy.agentContextHome, `old-${index}`));
        }
        yield* runShareInit(copy, remote, {setDefault: true, team: 'default'});
        yield* runShareSync(copy, {});
        expect(yield* fs.readFileString(canonicalResourceFile(copy.agentContextHome, URI))).toContain('Before.');
      }
    }),
  );

  rewriteTest('is not called damaged when only its owner, its rights or a missing commit stop Git', fixture =>
    Effect.gen(function* () {
      const {config, gitdir, root, worktree} = fixture;
      const fs = yield* FileSystem.FileSystem;
      const expectWhole = Effect.map(failureOf(runShareStatus(config, {})), message =>
        expect(message).not.toContain('To make a new clone'),
      );
      // The switch of the tests of Git for a repository of another user.
      yield* withEnvironment(
        'GIT_TEST_ASSUME_DIFFERENT_OWNER',
        '1',
        Effect.gen(function* () {
          // The Git configuration of the computer can accept each owner.
          vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
          vi.stubEnv('GIT_CONFIG_GLOBAL', join(root, 'no-gitconfig'));
          expect(yield* failureOf(runShareStatus(config, {}))).not.toBe('no failure');
          yield* expectWhole;
        }),
      );
      const objects = join(gitdir, 'objects');
      for (const name of ['..', ...(yield* fs.readDirectory(objects))]) {
        const folder = join(objects, name);
        yield* fs.chmod(folder, 0o000);
        yield* Effect.ensuring(expectWhole, fs.chmod(folder, 0o755).pipe(Effect.orDie));
      }
      yield* gitIn(worktree, 'update-ref', '-d', 'HEAD');
      yield* expectWhole;
      // Another name for a branch without a commit.
      yield* writeIn(gitdir, 'refs/heads/main', 'ref: refs/heads/other\n');
      yield* expectWhole;
    }),
  );

  rewriteTest('is initialized again for each of two teams', ({config, home, remote, root, seed}) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* runShareInit(config, remote, {readOnly: true, team: 'second'});
      const teams = join(home, 'share', 'teams.json');
      const outside = join(root, 'elsewhere');
      const inJson = (path: string) => EffectString.slice(1, -1)(JSON.stringify(path));
      for (const folder of ['teams', 'worktrees']) {
        const inside = join(home, 'share', folder);
        yield* fs.makeDirectory(outside, {recursive: true});
        yield* fs.rename(inside, join(outside, folder));
        const text = yield* fs.readFileString(teams);
        yield* fs.writeFileString(teams, EffectString.replaceAll(inJson(inside), inJson(join(outside, folder)))(text));
      }
      yield* runShareRemove(config, {team: 'default'});
      yield* runShareInit(config, remote, {team: 'default'});
      // That write of teams.json lost the recorded path of the other team.
      const message = yield* failureOf(runShareInit(config, remote, {team: 'second'}));
      expect(message).toContain('share remove --team second`');
      expect(message).toContain('again with `--read-only` and `--set-default`.');
      expect(message).not.toContain('share sync');
      const second = runShareInit(config, remote, {readOnly: true, setDefault: true, team: 'second'});
      expect(yield* failureOf(second)).not.toContain('--read-only');
      yield* runShareRemove(config, {team: 'second'});
      // A team with write access pushes this file when it is not there.
      yield* gitIn(seed, 'pull', '--quiet', 'origin', 'main');
      yield* fs.remove(join(seed, '.gitignore'));
      yield* commitIn(seed, 'no ignore file');
      yield* gitIn(seed, 'push', '--quiet', 'origin', 'HEAD:main');
      const head = yield* gitIn(remote, 'rev-parse', 'main');
      yield* second;
      yield* runShareSync(config, {team: 'second'});
      expect(yield* gitIn(remote, 'rev-parse', 'main')).toBe(head);
      expect(yield* readTeamsFile(config)).toMatchObject({
        defaultTeam: 'second',
        teams: {second: {access: 'read-only'}},
      });
      yield* runShareSync(config, {team: 'default'});
    }),
  );

  rewriteTest('is used when it has its own Git folder and teams.json names paths outside the home', fixture =>
    Effect.gen(function* () {
      const {config, home, root, worktree} = fixture;
      const fs = yield* FileSystem.FileSystem;
      const teams = join(home, 'share', 'teams.json');
      const gitdir = join(home, 'share', 'teams', 'default.gitdir');
      yield* commitIn(worktree, 'local work', {[noteFile('local-note')]: note('local-note', 'Local.')});
      const head = yield* gitIn(worktree, 'rev-parse', 'HEAD');
      yield* fs.remove(join(worktree, '.git'));
      yield* fs.rename(gitdir, join(worktree, '.git'));
      const recorded = join(root, 'elsewhere');
      yield* fs.writeFileString(
        teams,
        pipe(
          yield* fs.readFileString(teams),
          EffectString.replace(JSON.stringify(worktree), JSON.stringify(recorded)),
          EffectString.replace(JSON.stringify(gitdir), JSON.stringify(`${recorded}.gitdir`)),
        ),
      );
      const {output} = yield* captureConsole(runShareStatus(config, {}));
      expect(output).toContain('Team: default');
      expect(output).not.toContain('share remove');
      expect(yield* gitIn(worktree, 'rev-parse', 'HEAD')).toBe(head);
    }),
  );

  rewriteTest('is not removed with commits that are not pushed', ({config, home, worktree}) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const teams = join(home, 'share', 'teams.json');
      const before = yield* fs.readFileString(teams);
      // Threadnote makes such a commit itself.
      yield* commitIn(worktree, 'ignore', {'.gitignore': 'ignored\n'});
      const removal = yield* captureConsole(runShareRemove(config, {dryRun: true}));
      expect(removal.output).toContain(`Would update teams file: ${teams}`);
      const move = yield* captureConsole(runShareSetUrl(config, 'https://example.test/team.git', {dryRun: true}));
      expect(move.output).toContain(`Would write teams file: ${teams}`);
      yield* commitIn(worktree, 'local work', {[noteFile('local-note')]: note('local-note', 'Local.')});
      for (const dryRun of [true, false])
        expect(yield* failureOf(runShareRemove(config, {dryRun}))).toContain(
          'has 1 local commit(s) that are not pushed',
        );
      expect(yield* fs.readFileString(teams)).toBe(before);
      yield* runShareRemove(config, {keepFiles: true});
      expect(yield* gitIn(worktree, 'log', '-1', '--format=%s')).toContain('local work');
    }),
  );

  rewriteTest('leaves a copy of the notes when a removal can lose them', ({config, home, root}) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const waiting = noteFile('waiting-note');
      const purged = noteFile('purged-note');
      for (const clone of ['missing', 'empty', 'damaged', 'changed'] as const) {
        const keepFiles = clone === 'damaged';
        const copy = {...config, agentContextHome: join(root, clone)};
        const share = join(copy.agentContextHome, 'share');
        const worktree = join(share, 'worktrees', 'default');
        const store = canonicalResourceFile(copy.agentContextHome, 'threadnote://user/denys/memories/shared/default');
        yield* fs.copy(home, copy.agentContextHome);
        if (clone !== 'changed') yield* fs.remove(join(share, 'teams', 'default.gitdir'), {recursive: true});
        if (clone === 'damaged') yield* fs.makeDirectory(join(share, 'teams', 'default.gitdir'));
        if (clone === 'empty') {
          yield* fs.remove(join(worktree, '.git'));
          yield* gitIn(worktree, 'init', '--quiet');
        }
        yield* fs.symlink('.', join(worktree, 'durable', 'loop'));
        yield* writeIn(worktree, FILE, note('before-note', 'Changed by hand.'));
        yield* writeIn(store, waiting, note('waiting-note', 'Not pushed.'));
        yield* writeIn(store, purged, note('purged-note', SECRET));
        yield* writeIn(worktree, SHARE_PURGE_TOMBSTONE_FILE, tombstonesOf([note('purged-note', SECRET)], purged));

        const planned = yield* captureConsole(runShareRemove(copy, {dryRun: true, keepFiles}));
        expect(planned.output).toContain('Would keep a copy of');
        expect(yield* fs.exists(join(share, 'conflict-backups'))).toBe(false);
        expect(yield* fs.exists(join(store, waiting))).toBe(true);

        const removed = yield* captureConsole(runShareRemove(copy, {keepFiles}));
        expect(yield* fs.exists(store)).toBe(false);
        const [time = ''] = yield* fs.readDirectory(join(share, 'conflict-backups'));
        const backup = join(share, 'conflict-backups', time, 'default');
        expect(removed.output).toContain(join('share', 'conflict-backups', time, 'default'));
        expect(yield* fs.readFileString(join(backup, waiting, 'local.md'))).toContain('Not pushed.');
        expect(yield* fs.exists(join(backup, FILE, 'shared.md'))).toBe(!keepFiles);
        if (!keepFiles) expect(yield* fs.readFileString(join(backup, FILE, 'shared.md'))).toContain('Changed by hand.');
        expect(yield* fs.exists(join(backup, purged))).toBe(false);
      }
    }),
  );

  rewriteTest('is checked for commits also as the .git folder of the worktree', ({config, remote, root, worktree}) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* fs.remove(worktree, {recursive: true});
      yield* gitIn(root, 'clone', '--quiet', '--branch', 'main', remote, worktree);
      yield* gitIdentity(worktree);
      yield* commitIn(worktree, 'local work', {[noteFile('local-note')]: note('local-note', 'Local.')});
      expect(yield* failureOf(runShareRemove(config, {}))).toContain('has 1 local commit(s) that are not pushed');
      expect(yield* gitIn(worktree, 'log', '-1', '--format=%s')).toContain('local work');
    }),
  );

  rewriteTest('is reported by doctor when teams.json is broken', ({config, home}) =>
    Effect.gen(function* () {
      expect(yield* sharedTeamsCheck(config)).toMatchObject({status: 'ok'});
      for (const [content, reason] of [
        ['{"teams": {"default": {', 'Could not parse teams file'],
        ['{"teams": []}', 'Could not parse the teams'],
        ['', 'is empty'],
      ] as const) {
        yield* writeIn(join(home, 'share'), 'teams.json', content);
        expect(yield* sharedTeamsCheck(config)).toMatchObject({
          detail: expect.stringContaining(reason),
          status: 'fail',
        });
      }
    }),
  );
});
