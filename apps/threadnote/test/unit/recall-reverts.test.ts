import {expect, it} from '@effect/vitest';
import {SystemInfo} from '@threadnote/platform/system';
import {execFileSync} from '@threadnote/testing/node-child-process';
import {projectRecallMcpResponse} from '@threadnote/recall/mcp/response';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {readRecentReverts} from '@threadnote/threadnote/recall/reverts';
import {Array as EffectArray, Clock, Effect, FileSystem, Path} from 'effect';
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
const run = <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.scoped(effect).pipe(provideTestLayer(ApplicationLayer));

test('returns live standard and conventional reverts of the paths, newest first', () =>
  run(
    Effect.gen(function* () {
      const {commit, cwd, path} = yield* repository;
      const read = (paths: readonly string[], from = cwd) =>
        readRecentReverts({cwd: from, paths}).pipe(Effect.map(subjects));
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

test('bounds and cleans a hostile subject', () =>
  run(
    Effect.gen(function* () {
      const {commit, cwd} = yield* repository;
      const token = `ghp_${EffectString.repeat(9)('a1B2')}`;
      yield* commit(
        `revert: \u001b[31m\u0085\u2028\u202e ${EffectString.slice(0, 8)(token)}\u200b${EffectString.slice(8)(token)} ${EffectString.repeat(5_000)('x')}`,
      );
      const [line] = subjects(yield* readRecentReverts({cwd, paths: ['src/subject.ts']}));
      expect(line).toMatch(/^revert: /u);
      expect(line).not.toMatch(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
      expect(line).not.toContain('a1B2a1B2');
      expect(Array.from(line)).toHaveLength(200);
    }),
  ));

test('returns nothing without a repository and when Git fails or is slow, and ends the child', () =>
  run(
    Effect.gen(function* () {
      const {cwd, fs, path, root} = yield* repository;
      const system = yield* SystemInfo;
      const marker = path.join(root, 'pid');
      const read = (from: string, script?: string) =>
        Effect.gen(function* () {
          if (script !== undefined) {
            yield* fs.writeFileString(path.join(root, 'git'), `#!/bin/sh\n${script}\n`, {mode: 0o755});
          }
          const environment = {...system.environment(), PATH: `${root}:${system.environment().PATH}`};
          return yield* readRecentReverts({cwd: from, paths: ['src/subject.ts']}).pipe(
            Effect.provideService(
              SystemInfo,
              script === undefined ? system : {...system, environment: () => environment},
            ),
          );
        });
      expect(yield* read(root)).toEqual([]);
      expect(yield* read(path.join(root, 'absent'))).toEqual([]);
      expect(yield* read(cwd, 'exit 128')).toEqual([]);

      const started = yield* Clock.currentTimeMillis;
      expect(yield* read(cwd, `trap '' TERM\necho $$ > '${marker}'\nexec sleep 30`)).toEqual([]);
      expect((yield* Clock.currentTimeMillis) - started).toBeLessThan(3_000);
      const pid = Number(EffectString.trim(yield* fs.readFileString(marker)));
      expect(() => process.kill(pid, 0)).toThrow();
    }),
  ));

test('runs no signature program and no fsmonitor of the repository', () =>
  run(
    Effect.gen(function* () {
      const {commit, cwd, fs, path, root} = yield* repository;
      const signature = path.join(root, 'signature-ran');
      const monitor = path.join(root, 'monitor-ran');
      for (const [name, marker] of [
        ['gpg', signature],
        ['monitor', monitor],
      ]) {
        yield* fs.writeFileString(path.join(root, name), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, {mode: 0o755});
      }
      yield* commit('feat: base');
      yield* commit('Revert "feat: signed"');
      const [headers, message] = Effect2.pipe(git(cwd, ['cat-file', 'commit', 'HEAD']), EffectString.split('\n\n'));
      const signed = `${headers}\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n abc\n -----END PGP SIGNATURE-----\n\n${message}\n`;
      git(cwd, ['update-ref', 'HEAD', git(cwd, ['hash-object', '-t', 'commit', '-w', '--stdin'], signed)]);
      git(cwd, ['config', 'log.showSignature', 'true']);
      git(cwd, ['config', 'gpg.program', path.join(root, 'gpg')]);
      git(cwd, ['config', 'core.fsmonitor', path.join(root, 'monitor')]);

      expect(subjects(yield* readRecentReverts({cwd, paths: ['src/subject.ts']}))).toEqual(['Revert "feat: signed"']);
      expect(yield* fs.exists(signature)).toBe(false);
      expect(yield* fs.exists(monitor)).toBe(false);

      // Controls: plain Git commands run both programs in this repository.
      git(cwd, ['log', '-1']);
      git(cwd, ['status']);
      expect(yield* fs.exists(signature)).toBe(true);
      expect(yield* fs.exists(monitor)).toBe(true);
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

      expect(yield* readRecentReverts({cwd: clone, paths: ['src/subject.ts']})).toEqual([]);
      expect(yield* fs.exists(marker)).toBe(false);

      // Control: the same path-limited log fetches the missing trees.
      git(clone, ['log', '--format=%s', 'HEAD', '--', 'src/subject.ts']);
      expect(yield* fs.exists(marker)).toBe(true);
    }),
  ));

it('omits the lowest results for reverts, but never all of them', () => {
  const result = {category: 'memories', contextType: 'memory', score: 1, uri: 'threadnote://user/a/memories/b.md'};
  const project = (reverts: readonly string[]) =>
    projectRecallMcpResponse(
      // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The projection reads only these fields here.
      {queryExpansions: [], rankerVersion: 'test', results: [result as never], reverts},
      {budgetTokens: 700},
    ).text;
  expect(project(['- abc revert: small'])).toContain('- abc revert: small');
  const crowded = project([`- abc ${EffectString.repeat(2_000)('x')}`]);
  expect(crowded).toContain(result.uri);
  expect(crowded).not.toContain('xxxx');
});
