import {tmpdir} from '@threadnote/testing/node-os';
import {join} from '@threadnote/testing/node-path';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {runShareInit, syncSharedReposBeforeAgentRead} from '@threadnote/threadnote/effect/share';
import {runRemember} from '@threadnote/threadnote/memory/index';
import {runShareSetAccess} from '@threadnote/threadnote/share/admin';
import {resolveTeam} from '@threadnote/threadnote/share/core';
import {ingestSharedWorktree} from '@threadnote/threadnote/share/sync';
import {readShareReport} from '@threadnote/threadnote/share/sync_notices';
import {Array as EffectArray, Effect, FileSystem} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {afterEach, beforeEach, describe, expect, vi} from 'vitest';
import {refreshOldClone} from '../../src/share/line_endings.js';
import {
  canonicalResourceFile,
  commitIn,
  note,
  noteFile,
  type rewriteFixture,
  rewriteTest,
  SYSTEM_PATH,
  withEnvironment,
  writeIn,
} from '../helpers/share-sync.js';
import {gitIn} from '../helpers/team-memory-server.js';
import {PROJECT} from '../helpers/team-memory-writer.js';

type Fixture = Effect.Success<typeof rewriteFixture>;

const FILE = noteFile('before-note');
const FOLDER = 'agent-artifacts/skills/codex/lint';
const SKILL = `${FOLDER}/SKILL.md`;
const SCRIPT = `${FOLDER}/run.sh`;
/** The store refuses this name, so the note is never there. */
const ODD = `durable/projects/${PROJECT}/100% done.md`;
/** The texts in Git. A checkout of the seed can have CRLF on Windows. */
const TEXTS = {
  [FILE]: note('before-note', 'Before.'),
  [ODD]: note('odd-note', 'Done.'),
  [SCRIPT]: '#!/bin/sh\necho lint\n',
  [SKILL]: '# Lint\n\nRun it.\n',
};
const SHARED = 'threadnote://user/denys/memories/shared';
/** Windows has no execute bit and no folder without the right to write. */
const POSIX = process.platform !== 'win32';
const WINDOWS_SETTINGS = '[core]\n\tautocrlf = true\n';
const crlf = EffectString.replaceAll('\n', '\r\n');
/** The store has a note without the last line break. */
const inStore = EffectString.trimEnd;

/** The setting that Git for Windows has in its system configuration. */
const withWindowsGit = <A, E, R>({root}: Fixture, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const settings = join(root, 'gitconfig');
    yield* writeIn(root, 'gitconfig', WINDOWS_SETTINGS);
    const result = yield* withEnvironment('GIT_CONFIG_GLOBAL', settings, effect);
    expect(yield* fs.readFileString(settings)).toBe(WINDOWS_SETTINGS);
    return result;
  });

const setting = (worktree: string) =>
  gitIn(worktree, 'config', '--local', '--default', 'unset', '--get', 'core.autocrlf');
const indexOf = (worktree: string) => gitIn(worktree, 'ls-files', '-s');

/** Files and store copies as an older release has them on Windows: from a checkout with CRLF and a real ingest. */
const makeOldClone = ({config, home, seed, sync, worktree}: Fixture) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    yield* commitIn(seed, 'files', {
      ...TEXTS,
      '.gitattributes': '*.bat text eol=crlf\n*.id ident\n',
      'run.bat': 'echo\npause\n',
      'version.id': '$Id$\nversion\n',
    });
    yield* gitIn(seed, 'update-index', '--chmod=+x', SCRIPT);
    yield* gitIn(seed, 'commit', '--quiet', '-m', 'mode');
    yield* gitIn(seed, 'push', 'origin', 'main');
    // Without the next line, this sync converts the clone.
    yield* gitIn(worktree, 'config', 'core.autocrlf', 'false');
    yield* sync();
    yield* gitIn(worktree, 'config', '--unset', 'core.autocrlf');
    yield* gitIn(worktree, 'read-tree', '--empty');
    yield* gitIn(worktree, 'reset', '--quiet', '--hard');
    yield* fs.remove(canonicalResourceFile(home, `${SHARED}/default`), {recursive: true});
    // It fails for the odd name and takes the other files.
    yield* Effect.ignore(captureConsole(ingestSharedWorktree(config, (yield* resolveTeam(config, 'default')).config)));
    expect(yield* fs.readFileString(join(worktree, FILE))).toBe(crlf(TEXTS[FILE] ?? ''));
  });

const heads = ({remote, worktree}: Fixture) =>
  Effect.all([gitIn(worktree, 'rev-parse', 'HEAD'), gitIn(remote, 'rev-parse', 'main')]);

/** The files and the store copies have the exact text that Git has, and Git writes LF from now on. */
const expectLf = ({home, stored, worktree}: Fixture) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    expect(yield* setting(worktree)).toBe('input');
    for (const [file, text] of EffectRecord.toEntries(TEXTS))
      expect(yield* fs.readFileString(join(worktree, file))).toBe(text);
    expect(yield* fs.readFileString(join(worktree, '.gitignore'))).not.toContain('\r');
    expect(yield* stored(FILE)).toBe(inStore(TEXTS[FILE] ?? ''));
    expect(yield* stored(SKILL)).toBe(TEXTS[SKILL]);
    expect(yield* fs.exists(join(home, 'share', 'teams', 'default.gitdir', 'threadnote-line-endings.new'))).toBe(false);
  });

const expectClean = ({worktree}: Fixture) =>
  Effect.map(gitIn(worktree, 'status', '--porcelain'), status => expect(status).toBe(''));

describe('line endings of a team clone', () => {
  // The computer can have the setting, and each test chooses it for itself.
  beforeEach(() => {
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', join(tmpdir(), 'threadnote-no-gitconfig'));
  });
  afterEach(() => void vi.unstubAllEnvs());

  rewriteTest('a new clone has LF with the setting of Git for Windows, and no setting without it', fixture =>
    Effect.gen(function* () {
      const {config, home, remote, worktree} = fixture;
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
      const text = TEXTS[FILE] ?? '';
      expect(yield* fs.readFileString(join(windows, FILE))).toBe(text);
      expect(yield* fs.readFileString(canonicalResourceFile(home, `${SHARED}/windows/${FILE}`))).toBe(inStore(text));
    }),
  );

  rewriteTest('a sync gives an old clone and its store LF, and changes nothing else', fixture =>
    withWindowsGit(
      fixture,
      Effect.gen(function* () {
        const {config, home, stored, sync, worktree} = fixture;
        const fs = yield* FileSystem.FileSystem;
        yield* makeOldClone(fixture);
        const before = [yield* heads(fixture), yield* indexOf(worktree)];
        for (const file of [FILE, SKILL]) expect(yield* stored(file)).toContain('\r\n');
        // The store copy of an older release has a trailer, and another one has an edit.
        const [old, edited] = [noteFile('moved-note'), noteFile('edited-note')];
        const inStoreFile = (file: string) => canonicalResourceFile(home, `${SHARED}/default/${file}`);
        const text = note('moved-note', 'A note that moves.');
        const edit = crlf(note('edited-note', 'An edit in the store.'));
        yield* fs.writeFileString(inStoreFile(old), crlf(`${text}\n<!-- MEMORY_FIELDS\n{\n  "version": 1\n}\n-->\n`));
        yield* fs.writeFileString(inStoreFile(edited), edit);
        const ident = yield* fs.readFileString(join(worktree, 'version.id'));
        expect(ident).toMatch(/^\$Id: [0-9a-f]+ \$\r\n/u);
        const folder = join(worktree, FOLDER);
        if (POSIX) {
          // A file that cannot be replaced, as one that is open on Windows.
          yield* fs.chmod(folder, 0o555);
          yield* sync().pipe(Effect.ensuring(Effect.ignore(fs.chmod(folder, 0o755))));
          yield* expectClean(fixture);
          expect(yield* setting(worktree)).toBe('unset');
          expect(yield* fs.readFileString(join(worktree, SCRIPT))).toBe(crlf(TEXTS[SCRIPT] ?? ''));
          expect(yield* fs.readFileString(join(worktree, FILE))).toBe(TEXTS[FILE]);
        }
        const output = yield* sync();
        yield* expectLf(fixture);
        yield* expectClean(fixture);
        if (POSIX) expect((yield* fs.stat(join(worktree, SCRIPT))).mode & 0o777).toBe(0o755);
        // The team asks for CRLF in the first file, and `ident` changes the second one.
        expect(yield* fs.readFileString(join(worktree, 'run.bat'))).toBe('echo\r\npause\r\n');
        expect(yield* fs.readFileString(join(worktree, 'version.id'))).toBe(ident);
        expect(yield* sync()).toBe(output);
        expect(output).not.toContain(FILE);
        expect([yield* heads(fixture), yield* indexOf(worktree)]).toEqual(before);
        expect(yield* stored(old)).toBe(inStore(text));
        expect(yield* stored(edited)).toBe(edit);
        const replace = runRemember(config, {kind: 'durable', replace: `${SHARED}/default/${old}`, text: 'Replaced.'});
        expect((yield* captureConsole(replace)).output).toContain('Updated shared memory');
      }),
    ),
  );

  rewriteTest('the team gets only the edited lines of an edited file', fixture =>
    withWindowsGit(
      fixture,
      Effect.gen(function* () {
        const {onRemote, remote, stored, sync, worktree} = fixture;
        const fs = yield* FileSystem.FileSystem;
        yield* makeOldClone(fixture);
        const files = [noteFile('edited-note'), noteFile('moved-note')];
        const texts = [note('edited-note', 'Staged, then edited.'), note('moved-note', 'Edit in the file.')];
        yield* writeIn(worktree, files[0] ?? '', crlf(note('edited-note', 'Staged.')));
        yield* gitIn(worktree, 'add', '--', files[0] ?? '');
        yield* gitIn(worktree, 'update-index', '--chmod=+x', FILE);
        for (const [index, file] of files.entries()) yield* writeIn(worktree, file, crlf(texts[index] ?? ''));
        const state = Effect.all([
          indexOf(worktree),
          gitIn(worktree, 'status', '--porcelain'),
          Effect.forEach(files, file => fs.readFileString(join(worktree, file))),
        ]);
        const before = yield* state;
        expect(yield* refreshOldClone(worktree)).toBe(true);
        expect(yield* state).toEqual(before);
        yield* gitIn(worktree, 'update-index', '--chmod=-x', FILE);

        yield* sync();
        yield* expectLf(fixture);
        yield* expectClean(fixture);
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

  // The `git` in this test is a shell script.
  if (POSIX)
    rewriteTest('a Git command of the user during the conversion keeps its effect', fixture =>
      withWindowsGit(
        fixture,
        Effect.gen(function* () {
          const {root, sync, worktree} = fixture;
          const fs = yield* FileSystem.FileSystem;
          yield* makeOldClone(fixture);
          const before = yield* heads(fixture);
          yield* writeIn(root, 'staged.md', note('edited-note', 'Staged meanwhile.'));
          const blob = yield* gitIn(worktree, 'hash-object', '-w', '--no-filters', join(root, 'staged.md'));
          // The conversion reads the blobs after its list of the files.
          yield* writeIn(
            root,
            'bin/git',
            `#!/bin/sh
PATH='${SYSTEM_PATH}'
if [ "$3" = cat-file ] && [ ! -e '${root}/done' ]; then
  : > '${root}/done'
  git -C '${worktree}' update-index --chmod=+x '${FILE}'
  git -C '${worktree}' update-index --cacheinfo '100644,${blob},${noteFile('edited-note')}'
fi
exec git "$@"
`,
          );
          yield* fs.chmod(join(root, 'bin/git'), 0o755);
          yield* withEnvironment('PATH', `${join(root, 'bin')}:${SYSTEM_PATH}`, sync());
          expect(yield* fs.exists(join(root, 'done'))).toBe(true);
          const index = yield* indexOf(worktree);
          expect(index).toMatch(new RegExp(`^100755 .*\\t${FILE}$`, 'mu'));
          expect(index).toContain(`100644 ${blob} 0\t${noteFile('edited-note')}`);
          expect(yield* heads(fixture)).toEqual(before);
        }),
      ),
    );

  rewriteTest('a sync of a read-only team finishes a conversion that stopped before the index and the store', fixture =>
    withWindowsGit(
      fixture,
      Effect.gen(function* () {
        const {config, sync, worktree} = fixture;
        yield* makeOldClone(fixture);
        yield* runShareSetAccess(config, {mode: 'read-only'});
        // The files have LF, and the index still has the sizes with CRLF, which Git shows as changes.
        for (const [file, text] of EffectRecord.toEntries(TEXTS)) yield* writeIn(worktree, file, text);
        expect(yield* gitIn(worktree, 'status', '--porcelain')).toContain(FILE);
        expect(yield* sync()).toContain('push disabled');
        yield* expectLf(fixture);
        yield* expectClean(fixture);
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
        expect(warnings[0]).toContain('restored 1 tracked shared file change(s)');
        const [folder = ''] = yield* readShareReport(config, 'default', 'replaced');
        expect(yield* fs.readFileString(join(folder, noteFile('edited-note'), 'previous.md'))).toContain('Local edit.');
        yield* expectLf(fixture);
        yield* expectClean(fixture);
        expect(yield* fs.readFileString(join(worktree, file))).toBe(text);
        expect(yield* fs.readFileString(join(worktree, noteFile('edited-note')))).toBe(
          note('edited-note', 'Original.'),
        );
        expect(yield* stored(file)).toBe(inStore(text));
        expect(yield* heads(fixture)).not.toContain(before);
      }),
    ),
  );
});
