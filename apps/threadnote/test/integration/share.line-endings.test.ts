import {join} from '@threadnote/testing/node-path';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {runShareInit, syncSharedReposBeforeAgentRead} from '@threadnote/threadnote/effect/share';
import {runShareSetAccess} from '@threadnote/threadnote/share/admin';
import {resolveTeam} from '@threadnote/threadnote/share/core';
import {ingestSharedWorktree} from '@threadnote/threadnote/share/sync';
import {Array as EffectArray, Effect, FileSystem} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect} from 'vitest';
import {keepLineEndings} from '../../src/share/line_endings.js';
import {
  canonicalResourceFile,
  commitIn,
  note,
  noteFile,
  type rewriteFixture,
  rewriteTest,
  withEnvironment,
  writeIn,
} from '../helpers/share-sync.js';
import {gitIn} from '../helpers/team-memory-server.js';

type Fixture = Effect.Success<typeof rewriteFixture>;

const FILE = noteFile('before-note');
const SKILL = 'agent-artifacts/skills/codex/lint/SKILL.md';
const SCRIPT = 'agent-artifacts/skills/codex/lint/run.sh';
const SHARED = 'threadnote://user/denys/memories/shared';
const crlf = EffectString.replaceAll('\n', '\r\n');

/** The store has a note without the last line break. */
const inStore = EffectString.trimEnd;

/** The setting that Git for Windows has in its system configuration. */
const withWindowsGit = <A, E, R>({root}: Fixture, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const settings = join(root, 'gitconfig');
    yield* writeIn(root, 'gitconfig', '[core]\n\tautocrlf = true\n');
    return yield* withEnvironment('GIT_CONFIG_GLOBAL', settings, effect);
  });

const setting = (worktree: string) =>
  gitIn(worktree, 'config', '--local', '--default', 'unset', '--get', 'core.autocrlf');

/** Files and store copies as an older release has them on Windows: from a checkout with CRLF and a real ingest. */
const makeOldClone = ({config, home, seed, sync, worktree}: Fixture) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* writeIn(seed, SCRIPT, '#!/bin/sh\necho lint\n');
    yield* fs.chmod(join(seed, SCRIPT), 0o755);
    yield* commitIn(seed, 'files', {
      '.gitattributes': '*.bat text eol=crlf\n',
      'run.bat': 'echo\npause\n',
      [SKILL]: '# Lint\n\nRun it.\n',
    });
    yield* gitIn(seed, 'push', 'origin', 'main');
    // Without the next line, this sync converts the clone.
    yield* gitIn(worktree, 'config', 'core.autocrlf', 'false');
    yield* sync();
    yield* gitIn(worktree, 'config', '--unset', 'core.autocrlf');
    yield* gitIn(worktree, 'read-tree', '--empty');
    yield* gitIn(worktree, 'reset', '--quiet', '--hard');
    yield* fs.remove(canonicalResourceFile(home, `${SHARED}/default`), {recursive: true});
    yield* captureConsole(ingestSharedWorktree(config, (yield* resolveTeam(config, 'default')).config));
  });

const heads = ({remote, worktree}: Fixture) =>
  Effect.all([gitIn(worktree, 'rev-parse', 'HEAD'), gitIn(remote, 'rev-parse', 'main')]);

/** The clone is clean, and each file and each store copy has the exact text that Git has. */
const expectLf = ({home, seed, stored, worktree}: Fixture) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    expect(yield* gitIn(worktree, 'status', '--porcelain')).toBe('');
    expect(yield* setting(worktree)).toBe('input');
    for (const file of [FILE, SKILL, SCRIPT, '.gitignore'])
      expect(yield* fs.readFileString(join(worktree, file))).toBe(yield* fs.readFileString(join(seed, file)));
    expect(yield* stored(FILE)).toBe(inStore(yield* fs.readFileString(join(seed, FILE))));
    expect(yield* stored(SKILL)).toBe(yield* fs.readFileString(join(seed, SKILL)));
    expect(yield* fs.exists(join(home, 'share', 'teams', 'default.gitdir', 'threadnote-line-endings.new'))).toBe(false);
  });

describe('line endings of a team clone', () => {
  rewriteTest('a new clone has LF with the setting of Git for Windows, and no setting without it', fixture =>
    Effect.gen(function* () {
      const {config, home, remote, seed, worktree} = fixture;
      const fs = yield* FileSystem.FileSystem;
      expect(yield* setting(worktree)).toBe('unset');
      const init = (team: string) =>
        Effect.as(
          captureConsole(runShareInit(config, remote, {push: false, team})),
          join(home, 'share', 'worktrees', team),
        );
      expect(yield* setting(yield* init('plain'))).toBe('unset');
      const windows = yield* withWindowsGit(fixture, init('windows'));
      expect(yield* setting(windows)).toBe('input');
      const text = yield* fs.readFileString(join(seed, FILE));
      expect(yield* fs.readFileString(join(windows, FILE))).toBe(text);
      expect(yield* fs.readFileString(canonicalResourceFile(home, `${SHARED}/windows/${FILE}`))).toBe(inStore(text));
    }),
  );

  rewriteTest('a sync gives an old clone and its store LF, and changes nothing else', fixture =>
    withWindowsGit(
      fixture,
      Effect.gen(function* () {
        const {stored, sync, worktree} = fixture;
        const fs = yield* FileSystem.FileSystem;
        yield* makeOldClone(fixture);
        const before = yield* heads(fixture);
        for (const file of [FILE, SKILL]) {
          expect(yield* fs.readFileString(join(worktree, file))).toContain('\r\n');
          expect(yield* stored(file)).toContain('\r\n');
        }
        const output = yield* sync();
        yield* expectLf(fixture);
        expect((yield* fs.stat(join(worktree, SCRIPT))).mode & 0o777).toBe(0o755);
        // The team asks for CRLF here.
        expect(yield* fs.readFileString(join(worktree, 'run.bat'))).toBe('echo\r\npause\r\n');
        expect(yield* sync()).toBe(output);
        expect(output).not.toContain(FILE);
        expect(yield* heads(fixture)).toEqual(before);
      }),
    ),
  );

  rewriteTest('an edited file keeps its bytes, and the team gets only the edited lines', fixture =>
    withWindowsGit(
      fixture,
      Effect.gen(function* () {
        const {config, onRemote, remote, stored, sync, worktree} = fixture;
        const fs = yield* FileSystem.FileSystem;
        yield* makeOldClone(fixture);
        const files = [noteFile('edited-note'), noteFile('moved-note')];
        const texts = [note('edited-note', 'Staged edit.'), note('moved-note', 'Edit in the file.')];
        for (const [index, file] of files.entries()) yield* writeIn(worktree, file, crlf(texts[index] ?? ''));
        yield* gitIn(worktree, 'add', '--', files[0] ?? '');
        // A file that cannot be replaced, as one that is open on Windows.
        const locked = join(worktree, 'agent-artifacts/skills/codex/lint');
        yield* fs.chmod(locked, 0o555);
        const status = yield* gitIn(worktree, 'status', '--porcelain');
        const {config: team} = yield* resolveTeam(config, 'default');
        expect(yield* keepLineEndings(config, team)).toBe(true);
        expect(yield* gitIn(worktree, 'status', '--porcelain')).toBe(status);
        expect(yield* setting(worktree)).toBe('unset');
        for (const [index, file] of files.entries())
          expect(yield* fs.readFileString(join(worktree, file))).toBe(crlf(texts[index] ?? ''));
        expect(yield* fs.readFileString(join(worktree, SCRIPT))).toContain('\r\n');
        expect(yield* fs.readFileString(join(worktree, FILE))).not.toContain('\r');

        yield* fs.chmod(locked, 0o755);
        yield* sync();
        yield* expectLf(fixture);
        for (const [index, file] of files.entries()) {
          expect(`${yield* onRemote(file)}\n`).toBe(texts[index]);
          expect(yield* fs.readFileString(join(worktree, file))).toBe(texts[index]);
          expect(yield* stored(file)).toBe(inStore(texts[index] ?? ''));
        }
        expect(EffectString.split('\n')(yield* gitIn(remote, 'show', '--format=', '--numstat', 'main'))).toEqual(
          EffectArray.map(files, file => `1\t1\t${file}`),
        );
      }),
    ),
  );

  rewriteTest('a sync of a read-only team finishes a conversion that stopped before the store', fixture =>
    withWindowsGit(
      fixture,
      Effect.gen(function* () {
        const {config, sync, worktree} = fixture;
        const fs = yield* FileSystem.FileSystem;
        yield* makeOldClone(fixture);
        yield* runShareSetAccess(config, {mode: 'read-only'});
        // The files have LF, and the index still has the sizes with CRLF, which Git shows as changes.
        for (const file of [FILE, SKILL, '.gitignore'])
          yield* writeIn(
            worktree,
            file,
            EffectString.replaceAll('\r\n', '\n')(yield* fs.readFileString(join(worktree, file))),
          );
        expect(yield* gitIn(worktree, 'status', '--porcelain')).toContain(FILE);
        expect(yield* sync()).toContain('No upstream changes to reindex.');
        yield* expectLf(fixture);
      }),
    ),
  );

  rewriteTest('an automatic sync converts the clone before it takes new commits', fixture =>
    withWindowsGit(
      fixture,
      Effect.gen(function* () {
        const {config, seed, stored, worktree} = fixture;
        const fs = yield* FileSystem.FileSystem;
        yield* makeOldClone(fixture);
        const [before] = yield* heads(fixture);
        const file = noteFile('after-note');
        const text = note('after-note', 'A newer text.');
        yield* commitIn(seed, 'newer', {[file]: text});
        yield* gitIn(seed, 'push', 'origin', 'main');
        // The automatic sync takes this file back from Git, which writes CRLF at that time.
        yield* writeIn(worktree, noteFile('edited-note'), crlf(note('edited-note', 'Local edit.')));
        const {warnings} = yield* syncSharedReposBeforeAgentRead(config);
        expect(warnings).toEqual([expect.stringContaining('restored 1 tracked shared file change(s)')]);
        yield* expectLf(fixture);
        for (const name of [file, noteFile('edited-note')])
          expect(yield* fs.readFileString(join(worktree, name))).toBe(yield* fs.readFileString(join(seed, name)));
        expect(yield* stored(file)).toBe(inStore(text));
        expect(yield* heads(fixture)).not.toContain(before);
      }),
    ),
  );
});
