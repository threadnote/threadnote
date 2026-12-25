import {Array as EffectArray} from 'effect';
import {TestError} from '@threadnote/testing/test-error';
import {dirname, join} from '@threadnote/testing/node-path';
import {Cause, Effect, Exit, FileSystem} from 'effect';
import {describe, expect} from 'vitest';
import {clearAutoShareStateForTest, refreshSharedReposInBackground} from '@threadnote/threadnote/share/index';
import {
  resolveShareConflict as resolveShareConflictEffect,
  runShareInit as runShareInitEffect,
  runSharePublish as runSharePublishEffect,
  runShareSync as runShareSyncEffect,
  syncSharedReposBeforeAgentRead as syncSharedReposBeforeAgentReadEffect,
} from '@threadnote/threadnote/effect/share';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {
  runShareRemove as runShareRemoveEffect,
  runShareSetUrl as runShareSetUrlEffect,
} from '@threadnote/threadnote/share/admin';
import {publishShareGitChange} from '@threadnote/threadnote/share/git';
import {SHARE_PURGE_TOMBSTONE_FILE} from '@threadnote/threadnote/share/purge_tombstone';
import {runCommand} from '@threadnote/threadnote/utils';
import {gitIdentity, gitIn} from '../helpers/team-memory-server.js';
import {gitLeaks, LEAKED} from '../helpers/team-memory-purge.js';
import * as EffectString from 'effect/String';
import {
  runPrinted,
  canonicalResourceFile,
  note,
  noteFile,
  PURGED_VERSIONS,
  tombstonesOf,
  failureOf,
  writeIn,
  commitIn,
  rewriteTest,
  otherRemote,
  hashOf,
  SYSTEM_PATH,
  withEnvironment,
  cloneState,
  mirror,
} from '../helpers/share-sync.js';

describe('share sync after the remote address was changed', () => {
  // The new remote: a mirror of now, or from before the last commit, another share, or an empty one. The old remote: it
  // answers, it is gone, or it purged a memory that this clone did not see, or only fetched. `copy` is the repository
  // that the printed commands copy the share branch from: never over a branch with other commits.
  for (const [next, old, answer, copy] of [
    ['mirror', 'answers', 'accepts'],
    ['mirror', 'gone', 'accepts'],
    ['mirror with more', 'answers', 'accepts'],
    ['mirror', 'purged', 'accepts'],
    ['mirror', 'purged and gone', 'refuses', undefined],
    ['mirror', 'purged, fetched and gone', 'accepts'],
    ['older copy', 'answers', 'refuses', 'old remote'],
    ['older copy', 'gone', 'refuses', 'clone'],
    ['copy from before the purge', 'purged', 'refuses', undefined],
    ['another share', 'answers', 'refuses', undefined],
    ['empty', 'answers', 'refuses', 'old remote'],
    ['empty', 'gone', 'refuses', 'clone'],
    ['empty', 'purged', 'refuses', 'old remote'],
  ] as const)
    rewriteTest(`share set-url ${answer} a new remote: ${next}, the old one: ${old}`, fixture =>
      Effect.gen(function* () {
        const {config, expectPurged, purge, remote, root, seed, stored, sync, worktree} = fixture;
        const fs = yield* FileSystem.FileSystem;
        const older = yield* mirror(root, remote, 'older.git');
        yield* commitIn(seed, 'late', {[noteFile('late-note')]: note('late-note', 'Late.')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* sync();
        yield* commitIn(worktree, 'work', {[noteFile('work-note')]: note('work-note', 'Work.')});
        const unpurged = yield* mirror(root, remote, 'unpurged.git');
        const purged = EffectString.startsWith('purged')(old);
        if (purged) yield* purge();
        if (EffectString.includes('fetched')(old)) yield* refreshSharedReposInBackground(config, true);
        const address =
          next === 'older copy'
            ? older
            : next === 'copy from before the purge'
              ? unpurged
              : next === 'another share'
                ? yield* otherRemote(root, true)
                : next === 'empty'
                  ? yield* otherRemote(root, false)
                  : yield* mirror(root, remote, 'mirror.git');
        if (next === 'mirror with more') {
          yield* commitIn(seed, 'more', {[noteFile('more-note')]: note('more-note', 'More.')});
          yield* gitIn(seed, 'push', address, 'main');
        }
        const gone = EffectString.endsWith('gone')(old);
        if (gone) yield* fs.rename(remote, `${remote}.away`);
        const before = yield* cloneState(fixture);
        const {output, value: result} = yield* captureConsole(Effect.exit(runShareSetUrlEffect(config, address, {})));
        const message = Exit.isFailure(result) ? Cause.pretty(result.cause) : output;
        expect(EffectString.includes('did not answer')(message)).toBe(gone);
        if (answer === 'accepts') {
          expect(Exit.isSuccess(result), message).toBe(true);
          yield* sync();
          if (purged) {
            expect(yield* gitLeaks(address, 'reachable')).toEqual([]);
            expect(yield* stored(LEAKED)).toBeUndefined();
          }
          expect(yield* gitIn(address, 'show', `main:${noteFile('work-note')}`)).toContain('Work.');
        } else {
          expect(message).toMatch(/changed nothing.*share remove.*share init/u);
          expect(EffectString.includes('git clone')(message)).toBe(copy === 'old remote');
          expect(/can have text that was purged.*git -C .*worktrees.* push/u.test(message)).toBe(copy === 'clone');
          expect(message).not.toContain(address);
          expect(yield* cloneState(fixture)).toEqual(before);
          if (gone) yield* fs.rename(`${remote}.away`, remote);
          yield* sync();
          if (purged) {
            // Also what the comparison read is not left in the clone.
            expect(yield* failureOf(runShareSetUrlEffect(config, address, {}))).toContain('changed nothing');
            yield* expectPurged;
          }
          expect(yield* gitIn(remote, 'show', `main:${noteFile('work-note')}`)).toContain('Work.');
          const commands = yield* runPrinted(root, message, remote, address);
          expect(commands).toHaveLength(copy === 'old remote' ? 2 : copy === 'clone' ? 1 : 0);
          if (copy !== undefined) {
            yield* runShareSetUrlEffect(config, address, {});
            yield* sync();
            expect(yield* gitIn(address, 'rev-parse', 'main')).toBe(yield* gitIn(remote, 'rev-parse', 'main'));
            if (next === 'empty') {
              // Only the share branch: the old remote has another branch too.
              expect(yield* gitIn(address, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/main');
              expect(yield* gitLeaks(address, 'all')).toEqual(purged ? [] : expect.anything());
            }
          }
        }
        for (const name of ['before-note', 'late-note']) expect(yield* stored(noteFile(name)), name).toBeDefined();
      }),
    );

  rewriteTest('share set-url works again after it failed between its steps', fixture =>
    Effect.gen(function* () {
      const {config, purge, remote, root, stored, sync} = fixture;
      const fs = yield* FileSystem.FileSystem;
      yield* sync();
      yield* purge();
      const moved = yield* mirror(root, remote, 'mirror.git');
      const directory = join(root, 'failing-git');
      const real = EffectString.trim((yield* runCommand('which', ['git'])).stdout);
      yield* writeIn(
        directory,
        'git',
        `#!/bin/sh\ncase "$*" in *'config threadnote.shareremotehash'*) exit 41;; esac\nexec '${real}' "$@"\n`,
      );
      yield* fs.chmod(join(directory, 'git'), 0o755);
      const move = runShareSetUrlEffect(config, moved, {});
      expect(yield* withEnvironment('PATH', `${directory}:${SYSTEM_PATH}`, failureOf(move))).not.toBe('no failure');
      yield* move;
      yield* sync();
      expect(yield* stored(LEAKED)).toBeUndefined();
      expect(yield* gitLeaks(moved, 'reachable')).toEqual([]);
    }),
  );

  for (const [record, address] of [
    ['older', 'moved'],
    ['missing', 'moved'],
    ['damaged', 'moved'],
    ['erased', 'moved'],
    ['complete', 'moved'],
    ['complete', 'same'],
  ] as const)
    rewriteTest(`a purge with a record that is ${record} stays away after share set-url, ${address} address`, fixture =>
      Effect.gen(function* () {
        const {config, purge, remote, root, seed, stored, sync, worktree} = fixture;
        const fs = yield* FileSystem.FileSystem;
        const older = tombstonesOf(['gone\n'], noteFile('some-earlier'));
        yield* commitIn(seed, 'record', {[SHARE_PURGE_TOMBSTONE_FILE]: older});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* sync();
        yield* commitIn(worktree, 'laptop', {[noteFile('kept-note')]: note('kept-note', 'Kept.')});
        yield* purge(record === 'damaged' ? 'no record\n' : tombstonesOf(PURGED_VERSIONS));
        if (record === 'older') yield* commitIn(seed, 'restore', {[SHARE_PURGE_TOMBSTONE_FILE]: older});
        if (record === 'missing') {
          yield* gitIn(seed, 'rm', '--quiet', SHARE_PURGE_TOMBSTONE_FILE);
          yield* gitIn(seed, 'commit', '--quiet', '-m', 'no record');
        }
        if (record === 'erased') {
          const drop = `git rm --quiet --cached --ignore-unmatch ${SHARE_PURGE_TOMBSTONE_FILE}`;
          yield* gitIn(seed, 'filter-branch', '--force', '--index-filter', drop, 'main');
        }
        yield* gitIn(seed, 'push', '--force', 'origin', 'main');
        // An agent read fetches the new history, and does not follow it.
        yield* refreshSharedReposInBackground(config, true);
        yield* syncSharedReposBeforeAgentReadEffect(config);
        const moved = join(root, 'moved.git');
        if (address === 'moved') yield* fs.rename(remote, moved);
        const positions = yield* gitIn(worktree, 'reflog', 'show', '--format=%H', 'refs/remotes/origin/main');
        yield* runShareSetUrlEffect(config, address === 'moved' ? moved : remote, {});
        expect(yield* gitIn(worktree, 'reflog', 'show', '--format=%H', 'refs/remotes/origin/main')).toBe(positions);
        if (record === 'damaged' || record === 'erased') {
          // No commit has a purge that can be read, so the user decides, and no advice brings the text back.
          const message = yield* failureOf(sync());
          expect(message).toContain('so this can be a purge');
          expect(message).not.toContain('If it was a mistake');
          yield* sync({acceptRewrite: true});
        } else yield* sync();
        const target = address === 'moved' ? moved : remote;
        expect(yield* gitLeaks(target, 'reachable')).toEqual([]);
        expect(yield* stored(LEAKED)).toBeUndefined();
        expect(yield* gitIn(target, 'show', `main:${noteFile('kept-note')}`)).toContain('Kept.');
      }),
    );

  for (const next of ['another share', 'mirror'] as const)
    for (const how of ['sync', 'automatic sync', 'publish', 'write', 'conflict'] as const)
      rewriteTest(`an address that Git changed alone, to ${next}: ${how}`, fixture =>
        Effect.gen(function* () {
          const {config, home, remote, root, seed, stored, sync, worktree} = fixture;
          const fs = yield* FileSystem.FileSystem;
          yield* sync();
          const address =
            next === 'mirror' ? yield* mirror(root, remote, 'mirror.git') : yield* otherRemote(root, true);
          yield* gitIn(worktree, 'remote', 'set-url', 'origin', address);
          // A fetch by hand moves the known position.
          yield* gitIn(worktree, 'fetch', '--quiet', 'origin');
          const before = yield* cloneState(fixture);
          const target = yield* gitIn(address, 'rev-parse', 'main');
          const personal = 'threadnote://user/denys/memories/durable/projects/mobile-app/mine.md';
          const write = Effect.gen(function* () {
            yield* writeIn(worktree, noteFile('mine'), note('mine', 'Mine.'));
            yield* publishShareGitChange(worktree, noteFile('mine'), 'share: mine');
          });
          const pending = join(home, 'share', 'auto-sync-pending-reindexes.json');
          const edited = noteFile('edited-note');
          if (how === 'publish') {
            const file = canonicalResourceFile(home, personal);
            yield* fs.makeDirectory(dirname(file), {recursive: true});
            yield* fs.writeFileString(file, note('mine', 'Mine.'));
          }
          if (how === 'conflict') {
            const file = canonicalResourceFile(home, `threadnote://user/denys/memories/shared/default/${edited}`);
            yield* fs.writeFileString(file, note('edited-note', 'An edit in the store.'));
            const change = {path: join(worktree, edited), relativePath: edited, status: 'modified'};
            yield* fs.writeFileString(pending, JSON.stringify({teams: {default: [change]}, version: 1}));
            clearAutoShareStateForTest();
          }
          const act =
            how === 'sync'
              ? Effect.asVoid(sync())
              : how === 'publish'
                ? runSharePublishEffect(config, personal, {})
                : how === 'write'
                  ? write
                  : how === 'conflict'
                    ? resolveShareConflictEffect(config, `default:${edited}`, {take: 'local'})
                    : Effect.gen(function* () {
                        clearAutoShareStateForTest();
                        const {warnings} = yield* syncSharedReposBeforeAgentReadEffect(config);
                        return yield* TestError.make({message: EffectArray.join(warnings, ' ')});
                      });
          const message = yield* failureOf(act);
          if (how === 'automatic sync') expect(message).toContain('without `threadnote share set-url`');
          else if (next === 'another share') {
            expect(message).toMatch(/changed nothing.*changed without/u);
            // Also a write asks the old remote.
            expect(message).not.toContain('did not answer');
          } else {
            expect(message).toBe('no failure');
            const recorded = (yield* gitIn(worktree, 'config', 'threadnote.shareremotehash')) !== hashOf(before.config);
            expect(recorded).toBe(true);
            if (how !== 'sync') expect(yield* gitIn(address, 'rev-parse', 'main')).not.toBe(target);
            return;
          }
          if (how === 'write') yield* fs.remove(join(worktree, noteFile('mine')));
          expect(yield* cloneState(fixture)).toEqual(before);
          expect(yield* gitIn(address, 'rev-parse', 'main')).toBe(target);
          expect(yield* stored(noteFile('mine'))).toBeUndefined();
          // The way back.
          yield* runShareSetUrlEffect(config, remote, {});
          yield* fs.remove(pending, {force: true});
          clearAutoShareStateForTest();
          yield* commitIn(seed, 'next', {[noteFile('next-note')]: note('next-note', 'Next.')});
          yield* gitIn(seed, 'push', 'origin', 'main');
          yield* sync();
          expect(yield* stored(noteFile('next-note'))).toContain('Next.');
          expect(yield* stored(noteFile('before-note'))).toContain('Before.');
        }),
      );

  rewriteTest('a clone without a recorded address compares the present one with the team settings', fixture =>
    Effect.gen(function* () {
      const {config, remote, root, stored, sync, worktree} = fixture;
      const forget = gitIn(worktree, 'config', '--unset', 'threadnote.shareremotehash');
      const recorded = Effect.map(gitIn(worktree, 'config', '--local', '--list'), hashOf);
      const first = yield* recorded;
      yield* forget;
      yield* sync();
      expect(yield* recorded).toBe(first);

      yield* forget;
      const other = yield* otherRemote(root, true);
      const target = yield* gitIn(other, 'rev-parse', 'main');
      yield* gitIn(worktree, 'remote', 'set-url', 'origin', other);
      yield* writeIn(worktree, noteFile('mine'), note('mine', 'Mine.'));
      const write = publishShareGitChange(worktree, noteFile('mine'), 'share: mine');
      clearAutoShareStateForTest();
      const {warnings} = yield* syncSharedReposBeforeAgentReadEffect(config);
      expect(EffectArray.join(warnings, ' ')).toContain('without `threadnote share set-url`');
      for (const refused of [yield* failureOf(write), yield* failureOf(sync())])
        expect(refused).toContain('changed nothing');
      expect(yield* recorded).toBeUndefined();
      expect(yield* gitIn(other, 'rev-parse', 'main')).toBe(target);

      const present = yield* mirror(root, remote, 'mirror.git');
      yield* gitIn(worktree, 'remote', 'set-url', 'origin', present);
      yield* sync();
      expect(yield* recorded).not.toBe(first);
      expect(yield* gitIn(present, 'show', `main:${noteFile('mine')}`)).toContain('Mine.');
      expect(yield* stored(noteFile('before-note'))).toContain('Before.');
    }),
  );

  rewriteTest('share set-url refuses a copy of another share that a fetch by hand already used', fixture =>
    Effect.gen(function* () {
      const {config, remote, root, worktree} = fixture;
      const fs = yield* FileSystem.FileSystem;
      const other = yield* otherRemote(root, true);
      const copy = yield* mirror(root, other, 'copy.git');
      yield* gitIn(worktree, 'remote', 'set-url', 'origin', other);
      yield* gitIn(worktree, 'fetch', '--quiet', 'origin');
      yield* fs.remove(remote, {recursive: true});
      const message = yield* failureOf(runShareSetUrlEffect(config, copy, {}));
      expect(message).toContain('changed nothing');
      expect(message).not.toContain('git clone');
      expect(yield* gitIn(worktree, 'remote', 'get-url', 'origin')).toBe(other);
    }),
  );

  // A remote that went back from the last position that the clone saw: to push there brings back what it lost.
  for (const [how, fetched] of [
    ['by a forced reset', false],
    ['by a forced reset that the clone fetched', true],
    ['to an empty repository', false],
  ] as const)
    rewriteTest(`a shared write does not fill a remote that went back ${how}`, fixture =>
      Effect.gen(function* () {
        const {config, remote, root, seed, stored, sync, worktree} = fixture;
        const fs = yield* FileSystem.FileSystem;
        const late = noteFile('late-note');
        const older = yield* gitIn(seed, 'rev-parse', 'main');
        yield* commitIn(seed, 'late', {[late]: note('late-note', 'Late.')});
        yield* gitIn(seed, 'push', 'origin', 'main');
        yield* sync();
        const empty = how === 'to an empty repository';
        if (empty) {
          yield* gitIn(worktree, 'config', 'fetch.prune', 'true');
          yield* fs.remove(remote, {recursive: true});
          yield* gitIn(root, 'init', '--quiet', '--bare', '--initial-branch=main', remote);
        } else yield* gitIn(remote, 'update-ref', 'refs/heads/main', older);
        if (fetched) yield* refreshSharedReposInBackground(config, true);
        const refs = yield* gitIn(remote, 'for-each-ref');
        yield* writeIn(worktree, noteFile('mine'), note('mine', 'Mine.'));
        const write = yield* failureOf(publishShareGitChange(worktree, noteFile('mine'), 'share: mine'));
        expect(write).toMatch(/git push failed.*(\n.*)*stays in the local commits.*share sync/u);
        expect(yield* gitIn(remote, 'for-each-ref')).toBe(refs);
        expect(yield* gitIn(worktree, 'show', `HEAD:${noteFile('mine')}`)).toContain('Mine.');
        if (empty) {
          const message = yield* failureOf(sync());
          expect(message).toMatch(/has no branch main any more.*renamed.*share init.*purged there: `git -C/u);
          expect(yield* gitIn(remote, 'for-each-ref')).toBe('');
          expect(yield* stored(late)).toContain('Late.');
          expect(yield* runPrinted(root, message, '', '')).toHaveLength(1);
          yield* sync();
        } else expect(yield* sync({acceptRewrite: true})).toContain(`so this sync removes them here: ${late}.`);
        expect(yield* stored(late)).toEqual(empty ? expect.stringContaining('Late.') : undefined);
        const tree = yield* gitIn(remote, 'ls-tree', '-r', '--name-only', 'main');
        expect(EffectString.includes(late)(tree)).toBe(empty);
        expect(tree).toContain(noteFile('mine'));
      }),
    );

  rewriteTest('a share branch name that changes the terminal text is cleaned and is in no command', fixture =>
    Effect.gen(function* () {
      const {config, remote, root, sync, worktree} = fixture;
      const branch = 'ma\u202ein\u009b';
      yield* gitIn(remote, 'branch', branch, 'main');
      yield* gitIn(worktree, 'fetch', '--quiet', 'origin');
      yield* gitIn(worktree, 'checkout', '--quiet', '-b', branch, '--track', `origin/${branch}`);
      const older = yield* otherRemote(root, false);
      const refused = yield* failureOf(runShareSetUrlEffect(config, older, {}));
      yield* gitIn(remote, 'branch', '-D', branch);
      for (const message of [refused, yield* failureOf(sync())]) {
        expect(message).toContain('has no branch ma');
        expect(message).toContain('share init');
        expect(message).not.toMatch(/[\u202e\u009b]|`git /u);
      }
    }),
  );

  rewriteTest('a sync does not fill a remote that goes back between its fetch and its push', fixture =>
    Effect.gen(function* () {
      const {remote, root, seed, sync, worktree} = fixture;
      const fs = yield* FileSystem.FileSystem;
      // The last commits: the note of a colleague, and the .gitignore.
      const older = yield* gitIn(seed, 'rev-parse', 'main~2');
      yield* commitIn(worktree, 'mine', {[noteFile('mine')]: note('mine', 'Mine.')});
      const real = EffectString.trim((yield* runCommand('which', ['git'])).stdout);
      const directory = join(root, 'late-git');
      yield* writeIn(
        directory,
        'git',
        `#!/bin/sh\ncase "$*" in *' push '*) '${real}' --git-dir '${remote}' update-ref refs/heads/main ${older};; esac\nexec '${real}' "$@"\n`,
      );
      yield* fs.chmod(join(directory, 'git'), 0o755);
      const message = yield* withEnvironment('PATH', `${directory}:${SYSTEM_PATH}`, failureOf(sync()));
      expect(message).toContain('git push failed');
      expect(yield* gitIn(remote, 'rev-parse', 'main')).toBe(older);
      yield* sync({acceptRewrite: true});
      expect(yield* gitIn(remote, 'ls-tree', '-r', '--name-only', 'main')).not.toContain(noteFile('after-note'));
      expect(yield* gitIn(remote, 'show', `main:${noteFile('mine')}`)).toContain('Mine.');
    }),
  );

  rewriteTest('share set-url during an open rebase, and with a password in the address, prints no secret', fixture =>
    Effect.gen(function* () {
      const {config, remote, root, seed, sync, worktree} = fixture;
      const edited = noteFile('edited-note');
      const address = yield* mirror(root, remote, 'mirror.git');
      const secret = failureOf(runShareSetUrlEffect(config, 'https://user:hunter2secret@127.0.0.1:9/x.git', {}));
      expect(yield* secret).not.toContain('hunter2secret');
      const withPassword = 'https://user:hunter2secret@share.invalid/x.git';
      yield* gitIn(worktree, 'config', `url.${address}.insteadOf`, withPassword);
      const moved = yield* captureConsole(runShareSetUrlEffect(config, ` ${withPassword}\n`, {}));
      expect(moved.output).toContain('Updated shared team');
      expect(moved.output).not.toContain('hunter2secret');
      expect(yield* gitIn(worktree, 'config', 'remote.origin.url')).toBe(withPassword);
      yield* runShareSetUrlEffect(config, remote, {});
      yield* commitIn(seed, 'colleague', {[edited]: note('edited-note', 'From a colleague.')});
      yield* gitIn(seed, 'push', 'origin', 'main');
      yield* commitIn(worktree, 'laptop', {[edited]: note('edited-note', 'From the laptop.')});
      expect(yield* failureOf(sync())).toContain('reported conflicts');
      const before = yield* cloneState(fixture);
      expect(yield* failureOf(runShareSetUrlEffect(config, address, {}))).toContain(
        'Finish or abort the Git operation',
      );
      expect(yield* cloneState(fixture)).toEqual(before);
    }),
  );

  // Without an identity, Git cannot make the first commit of an empty share in `share init`. The remote that the share
  // moves to has `main` as its default branch, also when the share has another branch.
  for (const [branch, identity] of [
    ['main', true],
    ['main', false],
    ['team/notes', false],
  ] as const)
    rewriteTest(
      `a share that only this laptop pushed to moves to an empty repository after a copy, branch ${branch}, ${identity ? 'with' : 'without'} a Git identity`,
      fixture =>
        Effect.gen(function* () {
          const {config, home, root} = fixture;
          for (const [name, first] of [
            ['solo', branch],
            ['next', 'main'],
          ] as const)
            yield* gitIn(root, 'init', '--quiet', '--bare', `--initial-branch=${first}`, `${name}.git`);
          const [solo, next] = [join(root, 'solo.git'), join(root, 'next.git')];
          const identities = join(root, 'identity');
          yield* writeIn(
            root,
            'identity',
            `[user]\n\tuseConfigOnly = true\n${identity ? '\tname = Test\n\temail = test@example.com\n' : ''}`,
          );
          const init = runShareInitEffect(config, solo, {team: 'solo'});
          yield* withEnvironment('GIT_CONFIG_GLOBAL', identities, init);
          expect(yield* gitIn(solo, 'for-each-ref', '--format=%(refname)')).toBe(
            identity ? `refs/heads/${branch}` : '',
          );
          const worktree = join(home, 'share', 'worktrees', 'solo');
          yield* gitIdentity(worktree);
          yield* writeIn(worktree, noteFile('first-note'), note('first-note', 'First.'));
          yield* runShareSyncEffect(config, {team: 'solo'});
          const move = runShareSetUrlEffect(config, next, {team: 'solo'});
          const refused = yield* failureOf(move);
          expect(refused).toContain(`has no branch ${branch}`);
          expect(yield* runPrinted(root, refused, solo, next)).toHaveLength(2);
          yield* move;
          yield* writeIn(worktree, noteFile('second-note'), note('second-note', 'Second.'));
          yield* runShareSyncEffect(config, {team: 'solo'});
          const tree = yield* gitIn(next, 'ls-tree', '-r', '--name-only', branch);
          for (const name of ['first-note', 'second-note']) expect(tree).toContain(noteFile(name));
          expect(yield* gitIn(solo, 'ls-tree', '-r', '--name-only', branch)).not.toContain(noteFile('second-note'));

          // Another laptop gets the share branch, also when it is not the default one.
          yield* runShareInitEffect(config, next, {team: 'colleague'});
          const colleague = join(home, 'share', 'worktrees', 'colleague');
          expect(yield* gitIn(colleague, 'ls-files')).toContain(noteFile('second-note'));
          expect(yield* gitIn(next, 'for-each-ref', '--format=%(refname)')).toBe(`refs/heads/${branch}`);

          // The other way of the message: a new clone.
          const other = yield* otherRemote(root, true);
          expect(yield* failureOf(runShareSetUrlEffect(config, other, {team: 'solo'}))).toContain('share remove');
          yield* runShareRemoveEffect(config, {team: 'solo'});
          yield* runShareInitEffect(config, other, {team: 'solo'});
          expect(yield* gitIn(worktree, 'remote', 'get-url', 'origin')).toBe(other);
        }),
    );

  for (const readOnly of [false, true])
    rewriteTest(
      `a ${readOnly ? 'read-only' : 'writable'} clone of an empty remote takes the first commits of a colleague`,
      ({config, home, remote, root, seed, worktree: other}) =>
        Effect.gen(function* () {
          const address = join(root, 'empty.git');
          yield* gitIn(root, 'init', '--quiet', '--bare', '--initial-branch=main', 'empty.git');
          yield* writeIn(root, 'identity', '[user]\n\tuseConfigOnly = true\n');
          const sync = runShareSyncEffect(config, {team: 'reader'});
          yield* withEnvironment(
            'GIT_CONFIG_GLOBAL',
            join(root, 'identity'),
            runShareInitEffect(config, address, {readOnly, team: 'reader'}),
          );
          if (readOnly) expect((yield* captureConsole(sync)).output).toContain('has no commit yet');
          // The colleague ignores more files.
          const ignored = yield* (yield* FileSystem.FileSystem).readFileString(join(other, '.gitignore'));
          yield* commitIn(seed, 'ignore more', {'.gitignore': `${ignored}*.draft\n`});
          yield* gitIn(seed, 'push', '--quiet', 'origin', 'main');
          yield* gitIn(root, 'clone', '--quiet', '--bare', remote, 'copy.git');
          yield* gitIn(join(root, 'copy.git'), 'push', '--quiet', address, 'main');
          yield* sync;
          const worktree = join(home, 'share', 'worktrees', 'reader');
          expect(yield* gitIn(worktree, 'rev-parse', 'HEAD')).toBe(yield* gitIn(address, 'rev-parse', 'main'));
          expect(yield* gitIn(worktree, 'status', '--porcelain')).toBe('');
          const uri = `threadnote://user/denys/memories/shared/reader/${noteFile('before-note')}`;
          const fs = yield* FileSystem.FileSystem;
          expect(yield* fs.readFileString(canonicalResourceFile(home, uri))).toContain('Before.');
        }),
    );

  rewriteTest('a write in a clone of an empty remote joins the first commits of a colleague', fixture =>
    Effect.gen(function* () {
      const {config, home, remote, root} = fixture;
      const address = join(root, 'empty.git');
      yield* gitIn(root, 'init', '--quiet', '--bare', '--initial-branch=main', 'empty.git');
      yield* writeIn(root, 'identity', '[user]\n\tuseConfigOnly = true\n');
      const init = runShareInitEffect(config, address, {team: 'solo'});
      yield* withEnvironment('GIT_CONFIG_GLOBAL', join(root, 'identity'), init);
      const worktree = join(home, 'share', 'worktrees', 'solo');
      yield* gitIdentity(worktree);
      yield* gitIn(root, 'clone', '--quiet', '--bare', remote, 'copy.git');
      yield* gitIn(join(root, 'copy.git'), 'push', '--quiet', address, 'main');
      const first = yield* gitIn(address, 'rev-parse', 'main');
      yield* writeIn(worktree, noteFile('mine'), note('mine', 'Mine.'));
      yield* Effect.exit(publishShareGitChange(worktree, noteFile('mine'), 'share: mine'));
      yield* runShareSyncEffect(config, {team: 'solo'});
      yield* gitIn(address, 'merge-base', '--is-ancestor', first, 'main');
      const tree = yield* gitIn(address, 'ls-tree', '-r', '--name-only', 'main');
      for (const name of ['before-note', 'mine']) expect(tree).toContain(noteFile(name));
    }),
  );

  for (const push of [true, false])
    rewriteTest(`a write ${push ? 'with' : 'without'} a push is kept when the remote does not answer`, fixture =>
      Effect.gen(function* () {
        const {remote, sync, worktree} = fixture;
        const fs = yield* FileSystem.FileSystem;
        yield* sync();
        yield* fs.rename(remote, `${remote}.away`);
        yield* writeIn(worktree, noteFile('mine'), note('mine', 'Mine.'));
        const write = yield* failureOf(publishShareGitChange(worktree, noteFile('mine'), 'share: mine', {push}));
        if (push) expect(write).toContain('Your change stays in the local commits');
        else expect(write).toBe('no failure');
        expect(write).not.toContain('did not accept');
        expect(yield* gitIn(worktree, 'show', `HEAD:${noteFile('mine')}`)).toContain('Mine.');
        yield* fs.rename(`${remote}.away`, remote);
        yield* sync();
        expect(yield* gitIn(remote, 'show', `main:${noteFile('mine')}`)).toContain('Mine.');
      }),
    );

  rewriteTest(
    'a write without a push does not ask an address that Git changed alone, and the next sync does',
    fixture =>
      Effect.gen(function* () {
        const {config, home, remote, root, sync, worktree} = fixture;
        const fs = yield* FileSystem.FileSystem;
        yield* sync();
        const other = yield* otherRemote(root, true);
        const target = yield* gitIn(other, 'rev-parse', 'main');
        const personal = 'threadnote://user/denys/memories/durable/projects/mobile-app/mine.md';
        const file = canonicalResourceFile(home, personal);
        yield* fs.makeDirectory(dirname(file), {recursive: true});
        yield* fs.writeFileString(file, note('mine', 'Mine.'));
        yield* gitIn(worktree, 'remote', 'set-url', 'origin', other);
        yield* fs.rename(remote, `${remote}.away`);
        yield* runSharePublishEffect(config, personal, {push: false});
        const head = yield* gitIn(worktree, 'rev-parse', 'HEAD');
        yield* fs.rename(`${remote}.away`, remote);
        expect(yield* failureOf(sync())).toMatch(/changed nothing.*changed without/u);
        expect(yield* gitIn(worktree, 'rev-parse', 'HEAD')).toBe(head);
        expect(yield* gitIn(other, 'rev-parse', 'main')).toBe(target);
      }),
  );

  rewriteTest('the first commits of a share that could not be pushed get a command, and no second branch', fixture =>
    Effect.gen(function* () {
      const {config, home, root} = fixture;
      const address = join(root, 'empty.git');
      yield* gitIn(root, 'init', '--quiet', '--bare', '--initial-branch=main', 'empty.git');
      yield* writeIn(root, 'identity', '[user]\n\tname = Test\n\temail = test@example.com\n');
      const init = runShareInitEffect(config, address, {push: false, team: 'solo'});
      yield* withEnvironment('GIT_CONFIG_GLOBAL', join(root, 'identity'), init);
      const worktree = join(home, 'share', 'worktrees', 'solo');
      yield* gitIdentity(worktree);
      yield* writeIn(worktree, noteFile('mine'), note('mine', 'Mine.'));
      const sync = runShareSyncEffect(config, {team: 'solo'});
      const refused = yield* failureOf(sync);
      expect(refused).toMatch(
        /has no branch main\..*send the first commits.*can have text that was purged there: `git -C/u,
      );
      expect(yield* runPrinted(root, refused, '', '')).toHaveLength(1);
      yield* sync;
      expect(yield* gitIn(address, 'show', `main:${noteFile('mine')}`)).toContain('Mine.');

      yield* gitIn(address, 'branch', '-m', 'main', 'renamed');
      yield* gitIn(worktree, 'fetch', '--quiet', '--prune', 'origin');
      yield* writeIn(worktree, noteFile('next'), note('next', 'Next.'));
      const write = yield* failureOf(publishShareGitChange(worktree, noteFile('next'), 'share: next'));
      expect(write).toContain('the remote has other branches, but no branch main');
      expect(yield* failureOf(sync)).toMatch(/It has other branches, so initialize the team again/u);
      expect(yield* gitIn(address, 'for-each-ref', '--format=%(refname)')).toBe('refs/heads/renamed');
    }),
  );
});
