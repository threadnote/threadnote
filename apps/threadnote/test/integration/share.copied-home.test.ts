import {join} from '@threadnote/testing/node-path';
import {userShell} from '@threadnote/platform/command';
import {sharedTeamsCheck} from '@threadnote/threadnote/lifecycle';
import {runSharePublish, runShareSync, syncSharedReposBeforeAgentRead} from '@threadnote/threadnote/effect/share';
import {runRemember} from '@threadnote/threadnote/memory/index';
import {
  runShareInit,
  runShareRemove,
  runShareRename,
  runShareSetUrl,
  runShareStatus,
  runShareUnpublish,
} from '@threadnote/threadnote/share/admin';
import {runShareInstallArtifacts} from '@threadnote/threadnote/share/artifact/install';
import {readTeamsFile} from '@threadnote/threadnote/share/core';
import {shareSyncDoctorChecks} from '@threadnote/threadnote/share/sync_notices';
import {Array as EffectArray, Effect, FileSystem, Order, pipe} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect} from 'vitest';
import {
  canonicalResourceFile,
  commitIn,
  failureOf,
  note,
  noteFile,
  rewriteTest,
  writeIn,
} from '../helpers/share-sync.js';
import {gitIn} from '../helpers/team-memory-server.js';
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

  rewriteTest('is initialized again when it is missing', ({config, home, remote, root, worktree}) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* runRemember(config, {
        kind: 'durable',
        project: PROJECT,
        text: 'A note to publish.',
        topic: 'to-publish',
      });
      const source = `threadnote://user/denys/memories/durable/projects/${PROJECT}/to-publish.md`;
      yield* runShareInit(config, remote, {team: 'second'});
      const teams = join(home, 'share', 'teams.json');
      const outside = join(root, 'elsewhere');
      const clones = join(home, 'share', 'worktrees');
      const gitdirs = join(home, 'share', 'teams');
      yield* fs.rename(clones, outside);
      yield* fs.rename(gitdirs, `${outside}.gitdirs`);
      const inJson = (value: string) => EffectString.slice(1, -1)(JSON.stringify(value));
      const shell = userShell(process.platform);
      const program = `${shell.threadnote(home)} share`;
      const shows = (message: string, team: string, options: string) => {
        expect(message).toContain(`${program} remove --team ${team}\``);
        expect(message).toContain(`${program} init ${shell.quote(remote)} --team ${team}${options}\``);
      };
      // The recorded path is the missing one.
      const inside = yield* failureOf(runShareSync(config, {team: 'default'}));
      shows(inside, 'default', ' --set-default');
      expect(inside).not.toContain(teams);

      yield* fs.writeFileString(
        teams,
        pipe(
          yield* fs.readFileString(teams),
          EffectString.replaceAll(inJson(clones), inJson(outside)),
          EffectString.replaceAll(inJson(gitdirs), inJson(`${outside}.gitdirs`)),
        ),
      );
      const shared = {team: 'default'};
      for (const command of [
        failureOf(runShareSync(config, shared)),
        failureOf(runShareStatus(config, shared)),
        failureOf(runSharePublish(config, source, shared)),
        failureOf(runShareUnpublish(config, URI, {...shared, push: false})),
        failureOf(runShareRename(config, {...shared, dryRun: true, to: 'other'})),
        failureOf(runShareSetUrl(config, remote, {...shared, dryRun: true})),
        failureOf(runShareInstallArtifacts(config, {...shared, sync: false})),
      ]) {
        const message = yield* command;
        shows(message, 'default', ' --set-default');
        expect(message).toContain(join(outside, 'default'));
      }
      // An agent read keeps the reason for later sessions and for doctor.
      yield* syncSharedReposBeforeAgentRead(config);
      expect(yield* shareSyncDoctorChecks(config)).toHaveLength(2);

      const files = Effect.map(fs.readDirectory(outside, {recursive: true}), EffectArray.sort(Order.String));
      const old = yield* files;
      yield* runShareRemove(config, shared);
      // That write of teams.json loses the recorded path of the other team.
      const second = yield* failureOf(runShareSync(config, {team: 'second'}));
      shows(second, 'second', ' --set-default');
      yield* runShareRemove(config, {team: 'second'});
      yield* runShareInit(config, remote, {setDefault: true, team: 'default'});
      const {warnings} = yield* syncSharedReposBeforeAgentRead(config);
      expect(warnings).toEqual([]);
      expect(yield* shareSyncDoctorChecks(config)).toEqual([]);
      expect(yield* fs.exists(join(worktree, FILE))).toBe(true);
      expect(yield* files).toEqual(old);
    }),
  );

  rewriteTest('does not show a user part of its address', ({config, home, worktree}) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const teams = join(home, 'share', 'teams.json');
      const text = yield* fs.readFileString(teams);
      const {remote} = (yield* readTeamsFile(config)).teams.default;
      yield* fs.remove(worktree, {recursive: true});
      const shown = (address: string) =>
        Effect.andThen(
          fs.writeFileString(teams, EffectString.replaceAll(JSON.stringify(remote), JSON.stringify(address))(text)),
          failureOf(runShareStatus(config, {})),
        );
      const secret = yield* shown('https://example-token@example.com/team.git');
      expect(secret).toContain('share init <remote-url> --team');
      expect(secret).not.toContain('example-token');
      expect(yield* shown('ssh://git@example.com/team.git')).toContain('ssh://git@example.com/team.git');
      expect(yield* shown('git@example.com:team.git')).toContain('git@example.com:team.git');
    }),
  );

  rewriteTest('is not removed with commits that are not pushed', ({config, home, worktree}) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const teams = join(home, 'share', 'teams.json');
      const before = yield* fs.readFileString(teams);
      // Threadnote makes such a commit itself.
      yield* commitIn(worktree, 'ignore', {'.gitignore': 'ignored\n'});
      yield* runShareRemove(config, {dryRun: true});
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
