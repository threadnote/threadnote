import {join} from '@threadnote/testing/node-path';
import {sharedTeamsCheck} from '@threadnote/threadnote/lifecycle';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {runShareSync} from '@threadnote/threadnote/effect/share';
import {runRemember} from '@threadnote/threadnote/memory/index';
import {runShareRemove, runShareSetUrl} from '@threadnote/threadnote/share/admin';
import {Effect, FileSystem} from 'effect';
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
