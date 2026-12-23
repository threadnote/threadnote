import {expect, it} from '@effect/vitest';
import {SystemInfo} from '@threadnote/platform/system';
import {execFileSync} from '@threadnote/testing/node-child-process';
import {CommandExecutor} from '@threadnote/platform/command';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {readRecentReverts, readRevertHistory} from '@threadnote/threadnote/recall/reverts';
import {Array as EffectArray, Clock, Effect, FileSystem, Option, Path} from 'effect';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';
import {TestClock} from 'effect/testing';
import {provideTestLayer} from '../helpers/effect-layer.js';

const git = (cwd: string, args: readonly string[], input?: string): string =>
  EffectString.trim(
    execFileSync(
      'git',
      [
        '-c',
        'user.name=Threadnote Test',
        '-c',
        'user.email=threadnote@example.test',
        '-c',
        'commit.gpgsign=false',
        '-c',
        'core.hooksPath=/dev/null',
        ...args,
      ],
      {cwd, encoding: 'utf8', input},
    ),
  );

const repository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-reverts-'});
  const cwd = path.join(root, 'repository');
  yield* fs.makeDirectory(path.join(cwd, 'src'), {recursive: true});
  git(cwd, ['init', '--quiet', '--initial-branch=main']);
  let version = 0;
  const commit = (message: string, file = 'src/subject.ts') =>
    fs.writeFileString(path.join(cwd, file), `${++version}\n`).pipe(
      Effect.tap(() =>
        Effect.sync(() => {
          git(cwd, ['add', '.']);
          git(cwd, ['commit', '--quiet', '-F', '-'], message);
        }),
      ),
    );
  return {commit, cwd, fs, path, root};
});

const subjects = (lines: readonly string[]) =>
  EffectArray.map(EffectArray.drop(lines, 1), EffectString.replace(/^- [0-9a-f]+ \S+ /u, ''));
const test = (name: string, body: Parameters<typeof it.effect>[1]) =>
  it.effect(name, context => TestClock.withLive(body(context)), 60_000);
/** A loaded host can need more than the one second of the reader, so the tests of what it returns allow more. */
const patient = Effect.updateService(CommandExecutor, executor => ({
  ...executor,
  execute: (executable, args, options) => executor.execute(executable, args, {...options, timeoutMs: 30_000}),
}));
const run = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.scoped(effect).pipe(provideTestLayer(ApplicationLayer));

test('returns live standard and conventional reverts of the paths, newest first', () =>
  run(
    Effect.gen(function* () {
      const {commit, cwd, path} = yield* repository;
      const read = (paths: readonly string[], from = cwd) =>
        readRecentReverts({cwd: from, paths}).pipe(patient, Effect.map(subjects));
      yield* commit('feat: base');
      expect(yield* read(['src/subject.ts'])).toEqual([]);
      yield* commit('Revert "feat: oldest" (#3)');
      yield* commit('revert(cache)!: drop the key fence');
      yield* commit('Revert "feat: reapplied" (#4)');
      yield* commit('Reapply "feat: reapplied" (#5)');
      yield* commit('Revert "feat: undone"');
      yield* commit('Revert "Revert "feat: undone""');
      yield* commit('fix: keep the key\n\nRevert "feat: in the body"\nrevert: in the body');
      yield* commit('Revert "feat: other file"', 'src/other.ts');

      expect(yield* read(['src/subject.ts'])).toEqual([
        'revert(cache)!: drop the key fence',
        'Revert "feat: oldest" (#3)',
      ]);
      // At most two over all paths, and a path from a subdirectory is relative to the root.
      expect(yield* read(['src/subject.ts', 'src/other.ts', 'cgs_0', '../x'], path.join(cwd, 'src'))).toEqual([
        'Revert "feat: other file"',
        'revert(cache)!: drop the key fence',
      ]);
      expect(yield* read([':(top)', '--all'])).toEqual([]);

      yield* commit('Revert "feat: reapplied" (#6)');
      expect((yield* read(['src/subject.ts']))[0]).toBe('Revert "feat: reapplied" (#6)');
    }),
  ));

test('returns a revert from a merged branch that changed the path back', () =>
  run(
    Effect.gen(function* () {
      const {commit, cwd} = yield* repository;
      yield* commit('feat: base', 'src/subject.ts');
      git(cwd, ['switch', '--quiet', '-c', 'feature']);
      yield* commit('feat: feature', 'src/other.ts');
      git(cwd, ['switch', '--quiet', 'main']);
      const before = git(cwd, ['show', 'HEAD:src/subject.ts']);
      yield* commit('feat: change');
      const restore = (message: string, content: string) =>
        Effect.gen(function* () {
          yield* (yield* FileSystem.FileSystem).writeFileString(`${cwd}/src/subject.ts`, content);
          git(cwd, ['commit', '--quiet', '-am', message]);
        });
      yield* restore('Revert "feat: change"', `${before}\n`);
      git(cwd, ['switch', '--quiet', 'feature']);
      git(cwd, ['merge', '--quiet', '--no-ff', '--no-edit', 'main']);
      const read = readRecentReverts({cwd, paths: ['src/subject.ts']}).pipe(patient, Effect.map(subjects));
      expect(yield* read).toEqual(['Revert "feat: change"']);

      yield* restore('Reapply "feat: change"', 'reapplied\n');
      expect(yield* read).toEqual([]);
      yield* restore('Revert "Reapply "feat: change""', `${before}\n`);
      expect(yield* read).toEqual(['Revert "Reapply "feat: change""']);
    }),
  ));

test('bounds and cleans a hostile subject', () =>
  run(
    Effect.gen(function* () {
      const {commit, cwd} = yield* repository;
      const token = `ghp_${EffectString.repeat(9)('a1B2')}`;
      // A selector and a control character split two secrets. The longer subject is not parsed at all.
      const split = (separator: string) =>
        `${EffectString.slice(0, 8)(token)}${separator}${EffectString.slice(8)(token)}`;
      yield* commit(
        `revert: \u001b[31m\u0085\u2028\u202e ${split('\u034f')} ${split('\u0001')} ${EffectString.repeat(1_500)('x')}`,
      );
      yield* commit(`revert: ${EffectString.repeat(2_000)('y')}`);
      const lines = subjects(yield* readRecentReverts({cwd, paths: ['src/subject.ts']}).pipe(patient));
      expect(lines).toHaveLength(1);
      const [line] = lines;
      expect(line).toMatch(/^revert: /u);
      expect(line).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u);
      expect(line).not.toContain('a1B2a1B2');
      expect(Array.from(line)).toHaveLength(200);
    }),
  ));

test('returns nothing without a repository and when Git fails or is slow, and ends the child', () =>
  run(
    Effect.gen(function* () {
      const {commit, cwd, fs, path, root} = yield* repository;
      const system = yield* SystemInfo;
      const marker = path.join(root, 'pid');
      const read = (from: string, script?: string) =>
        Effect.gen(function* () {
          if (script !== undefined) {
            yield* fs.writeFileString(path.join(root, 'git'), `#!/bin/sh\n${script}\n`, {mode: 0o755});
          }
          const environment = {...system.environment(), PATH: `${root}:${system.environment().PATH}`};
          const input = {cwd: from, paths: ['src/subject.ts']};
          return yield* Effect.all([readRecentReverts(input), readRevertHistory(input)]).pipe(
            Effect.provideService(
              SystemInfo,
              script === undefined ? system : {...system, environment: () => environment},
            ),
          );
        });
      yield* commit('Revert "feat: present"');
      const [lines, history] = yield* read(cwd).pipe(patient);
      expect(subjects(lines)).toEqual(['Revert "feat: present"']);
      expect(history).toEqual(Option.some(lines));
      // The edit hook must tell a failure from a history without reverts.
      const unread = [[], Option.none()];
      expect(yield* read(root)).toEqual(unread);
      expect(yield* read(path.join(root, 'absent'))).toEqual(unread);
      expect(yield* read(cwd, 'exit 128')).toEqual(unread);
      expect(yield* read(cwd, 'exit 0')).toEqual([[], Option.some([])]);

      const started = yield* Clock.currentTimeMillis;
      expect(yield* read(cwd, `trap '' TERM\necho $$ > '${marker}'\nexec sleep 30`)).toEqual(unread);
      expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(5_000);
      const pid = Number(EffectString.trim(yield* fs.readFileString(marker)));
      expect(() => process.kill(pid, 0)).toThrow();
    }),
  ));

test('runs no signature program of the repository', () =>
  run(
    Effect.gen(function* () {
      const {commit, cwd, fs, path, root} = yield* repository;
      const signature = path.join(root, 'signature-ran');
      yield* fs.writeFileString(path.join(root, 'gpg'), `#!/bin/sh\ntouch '${signature}'\nexit 1\n`, {mode: 0o755});
      yield* commit('feat: base');
      yield* commit('Revert "feat: signed"');
      const [headers, message] = Effect2.pipe(git(cwd, ['cat-file', 'commit', 'HEAD']), EffectString.split('\n\n'));
      const signed = `${headers}\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abc\n -----END PGP SIGNATURE-----\n\n${message}\n`;
      git(cwd, ['update-ref', 'HEAD', git(cwd, ['hash-object', '-t', 'commit', '-w', '--stdin'], signed)]);
      git(cwd, ['config', 'log.showSignature', 'true']);
      git(cwd, ['config', 'gpg.program', path.join(root, 'gpg')]);

      const lines = yield* readRecentReverts({cwd, paths: ['src/subject.ts']}).pipe(patient);
      expect(subjects(lines)).toEqual(['Revert "feat: signed"']);
      expect(yield* fs.exists(signature)).toBe(false);

      // Control: a plain Git log runs the program in this repository.
      git(cwd, ['log', '-1']);
      expect(yield* fs.exists(signature)).toBe(true);
    }),
  ));

test('fetches nothing in a partial clone', () =>
  run(
    Effect.gen(function* () {
      const {commit, cwd, fs, path, root} = yield* repository;
      yield* commit('feat: base');
      yield* commit('Revert "feat: remote"');
      git(cwd, ['config', 'uploadpack.allowFilter', 'true']);
      const clone = path.join(root, 'clone');
      git(root, ['clone', '--quiet', '--no-checkout', '--filter=tree:0', `file://${cwd}`, clone]);
      const marker = path.join(root, 'fetched');
      yield* fs.writeFileString(
        path.join(root, 'upload-pack'),
        `#!/bin/sh\ntouch '${marker}'\nexec git-upload-pack "$@"\n`,
        {mode: 0o755},
      );
      git(clone, ['config', 'remote.origin.uploadpack', path.join(root, 'upload-pack')]);

      expect(yield* readRecentReverts({cwd: clone, paths: ['src/subject.ts']}).pipe(patient)).toEqual([]);
      expect(yield* fs.exists(marker)).toBe(false);

      // Control: the same path-limited log fetches the missing trees.
      git(clone, ['log', '--format=%s', 'HEAD', '--', 'src/subject.ts']);
      expect(yield* fs.exists(marker)).toBe(true);
    }),
  ));
