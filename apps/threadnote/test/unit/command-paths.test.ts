import * as BunPath from '@effect/platform-bun/BunPath';
import {expect, it} from '@effect/vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {
  checkedPaths,
  commandPaths as commandWords,
  NAMED_PATHS_MAXIMUM,
} from '../../src/context_brief/command_paths.js';
import {findNamedFiles} from '../../src/context_brief/named_files.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

/** The paths at which the hook looks for a command. */
const commandPaths = Effect.fnUntraced(function* (command: string, folder: string) {
  return checkedPaths(yield* Path.Path, folder, yield* commandWords(command, folder));
});

/** `ROOT` is the repository and the folder of the session, `LINKED` a worktree of it, and `FOREIGN` another repository. */
const commands: Readonly<Record<string, readonly [command: string, files: readonly string[]]>> = {
  'sed -i with a relative path': [`sed -i '' 's/a/b/' src/a.ts`, ['ROOT/src/a.ts']],
  'cat with an absolute path': ['cat ROOT/src/a.ts | head -5', ['ROOT/src/a.ts']],
  redirections: ['sort <src/a.ts >src/b.ts 2>>src/c.ts&', ['ROOT/src/a.ts', 'ROOT/src/b.ts', 'ROOT/src/c.ts']],
  'paths with a line': [
    'code src/a.ts:12 src/b.ts:3:7 src/c.ts:3-9',
    ['ROOT/src/a.ts', 'ROOT/src/b.ts', 'ROOT/src/c.ts'],
  ],
  'a Python script in a heredoc': [
    `python3 - <<'EOF'\nimport re\np = 'src/a.ts'  # don't\ns = open("src/b.ts").read()\nEOF`,
    ['ROOT/src/a.ts', 'ROOT/src/b.ts'],
  ],
  'a Python script in an argument': [
    `python3 -c "open('src/a.ts', 'w').write(open('src/(b) c.ts').read() + '\\n')"`,
    ['ROOT/src/a.ts', 'ROOT/src/(b) c.ts'],
  ],
  'spaces with quotes or a backslash': [
    `cat "src/(b) c.ts" src/with\\ space.ts`,
    ['ROOT/src/(b) c.ts', 'ROOT/src/with space.ts'],
  ],
  'a relative path after cd to a worktree': ['cd LINKED && cat src/a.ts', ['LINKED/src/a.ts']],
  'a relative path after two cd': [`cd 'src'; cd ..\ncat src/a.ts`, ['ROOT/src/a.ts']],
  'cd to an unknown folder': ['cd "$DIR" && cat src/a.ts ROOT/src/b.ts', ['ROOT/src/b.ts']],
  'a name without a slash or a dot': ['make -f Makefile all', ['ROOT/Makefile']],
  'the value of an option or a variable': ['FILE=src/a.ts tool --config=src/b.ts', ['ROOT/src/a.ts', 'ROOT/src/b.ts']],
  'a link and its target': ['cat src/link.ts src/a.ts', ['ROOT/src/a.ts']],
  'the end of a sentence': ['git commit -m "Fix src/a.ts."', ['ROOT/src/a.ts']],
  options: ['tool -src/a.ts --src/a.ts', []],
  URLs: ['curl https://example.test/src/a.ts?file=src/b.ts file://src/c.ts', []],
  folders: ['ls src . .. /', []],
  'missing files': ['cat src/none.ts', []],
  'variables and patterns': ['cat $DIR/src/a.ts "$X"src/*.ts src/{a,b}.ts ~/src/a.ts `echo`', []],
  'files outside the repository': ['cat FOREIGN/src/a.ts ../foreign/src/a.ts OUTSIDE', []],
};

it.effect('finds the files of the repository that a command names as plain text', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-command-paths-'}));
    const folder = {
      FOREIGN: path.join(base, 'foreign'),
      LINKED: path.join(base, 'linked'),
      OUTSIDE: path.join(base, 'outside.ts'),
      ROOT: path.join(base, 'root'),
    };
    yield* fs.writeFileString(folder.OUTSIDE, '');
    for (const root of [folder.ROOT, folder.FOREIGN, folder.LINKED]) {
      yield* fs.makeDirectory(path.join(root, 'src'), {recursive: true});
      yield* fs.writeFileString(path.join(root, 'Makefile'), '');
      for (const name of ['a.ts', 'b.ts', 'c.ts', '(b) c.ts', 'with space.ts'])
        yield* fs.writeFileString(path.join(root, 'src', name), '');
      yield* fs.symlink('a.ts', path.join(root, 'src', 'link.ts'));
      if (root === folder.LINKED) continue;
      for (const name of ['objects', 'refs']) yield* fs.makeDirectory(path.join(root, '.git', name), {recursive: true});
      yield* fs.writeFileString(path.join(root, '.git', 'HEAD'), 'ref: refs/heads/main\n');
    }
    const entry = path.join(folder.ROOT, '.git', 'worktrees', 'linked');
    yield* fs.makeDirectory(entry, {recursive: true});
    yield* fs.writeFileString(path.join(entry, 'commondir'), '../..\n');
    yield* fs.writeFileString(path.join(entry, 'gitdir'), `${path.join(folder.LINKED, '.git')}\n`);
    yield* fs.writeFileString(path.join(folder.LINKED, '.git'), `gitdir: ${entry}\n`);

    const real = (text: string) =>
      EffectArray.reduce(EffectRecord.toEntries(folder), text, (result, [name, directory]) =>
        EffectString.replaceAll(name, directory)(result),
      );
    for (const [name, [command, files]] of EffectRecord.toEntries(commands)) {
      const found = yield* findNamedFiles({
        cwd: folder.ROOT,
        reader: undefined,
        target: {command: real(command)},
        tool: 'read',
      });
      expect([name, EffectArray.map(found.files, file => file.path)]).toEqual([name, EffectArray.map(files, real)]);
    }
  }).pipe(provideTestLayer(ApplicationLayer)),
);

it.effect('drops a Windows path on another host, before any look at it', () =>
  Effect.gen(function* () {
    const command = `cat '\\\\other\\share\\a.ts' //other/share/b.ts '\\\\.\\pipe\\c.ts' '\\\\Host\\share\\d.ts' src/e.ts`;
    const shares = (text: string, folder: string) =>
      Effect.map(commandPaths(text, folder), EffectArray.filter(EffectString.startsWith('\\\\')));
    expect(yield* commandPaths(command, 'C:\\w')).toContain('C:\\w\\src\\e.ts');
    expect(yield* shares(command, 'C:\\w')).toEqual([]);
    expect(yield* shares("cd '\\\\other\\share' && cat a.ts", 'C:\\w')).toEqual([]);
    const own = yield* shares(command, '\\\\host\\share\\w');
    expect(own).toContain('\\\\Host\\share\\d.ts');
    expect(own).toContain('\\\\host\\share\\w\\src\\e.ts');
    expect(EffectArray.filter(own, file => !/^\\\\host\\share\\/iu.test(file))).toEqual([]);
  }).pipe(provideTestLayer(BunPath.layerWin32)),
);

it.effect('reads a limited part of the command and gives a limited number of paths', () =>
  Effect.gen(function* () {
    const names = EffectArray.join(
      EffectArray.makeBy(200, index => `word${index} f${index}.ts`),
      ' ',
    );
    const paths = yield* commandPaths(names, '/w');
    expect(paths).toHaveLength(NAMED_PATHS_MAXIMUM);
    // Names that look like a path come first.
    expect(paths[NAMED_PATHS_MAXIMUM - 1]).toBe('/w/f63.ts');
    // Many `cd` give a folder that is too long to be a path.
    expect(yield* commandPaths(`${EffectString.repeat(10_000)('cd a;')}cat a.ts`, '/w')).toEqual([]);
    expect(yield* commandPaths(`${EffectString.repeat(64 * 1024)(' ')}a.ts`, '/w')).toEqual([]);
  }).pipe(provideTestLayer(ApplicationLayer)),
);
