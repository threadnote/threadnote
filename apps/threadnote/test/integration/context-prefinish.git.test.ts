import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect, it} from '@effect/vitest';
import {ConfigProvider, Effect, FileSystem, Path} from 'effect';
import {TestClock} from 'effect/testing';
import {CodeGraphIndexer} from '@threadnote/graph/indexer';
import {runCommandEffect} from '@threadnote/platform/command';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {readPrefinishCheck, type PrefinishRead, type PrefinishReport} from '../../src/context_check/prefinish.js';
import {recordTestRun, writeTestRunSessionBoundary} from '../../src/test_runs/store.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const MATH_PY = 'def add(a, b):\n    return a + b\n\n\ndef sub(a, b):\n    return a - b\n';
const EDITED_MATH_PY = 'def add(a, b):\n    total = a + b\n    return total\n\n\ndef sub(a, b):\n    return a - b\n';
const USE_PY = 'from math_ops import add\n\n\ndef total():\n    return add(1, 2)\n';
const testFile = (name: string) => `from math_ops import add\n\n\ndef test_${name}():\n    assert add(1, 2) == 3\n`;

const report = (read: PrefinishRead): PrefinishReport => {
  if ('unavailable' in read) throw new Error(read.unavailable);
  return read.report;
};

/** An empty repository on `main` with a separate Threadnote home. */
const fixtureRepository = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-prefinish-'});
  const repo = path.join(yield* fs.realPath(root), 'repo');
  const home = path.join(root, 'home');
  yield* fs.makeDirectory(repo);
  yield* fs.makeDirectory(home);
  const config: RuntimeConfig = {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    manifestPath: path.join(home, 'manifest.yaml'),
    user: 'tester',
  };
  const write = (file: string, content: string) =>
    Effect.gen(function* () {
      yield* fs.makeDirectory(path.dirname(path.join(repo, file)), {recursive: true});
      yield* fs.writeFileString(path.join(repo, file), content);
    });
  const git = (args: readonly string[]) => runCommandEffect('git', ['-C', repo, ...args]);
  const commit = (message: string) =>
    Effect.gen(function* () {
      yield* git(['add', '.']);
      yield* git([
        '-c',
        'user.name=Fixture',
        '-c',
        'user.email=fixture@example.invalid',
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'commit.gpgsign=false',
        'commit',
        '-qm',
        message,
      ]);
    });
  yield* git(['init', '-q', '--initial-branch=main']);
  return {commit, config, git, home, repo, write};
});

describe('context prefinish over a real Git worktree and graph', () => {
  it.effect(
    'states the merge base or an explicit base, includes untracked files, and reports run status per covering test',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const indexer = yield* CodeGraphIndexer;
        const {commit, config, git, home, repo, write} = yield* fixtureRepository;
        yield* write('math_ops.py', MATH_PY);
        yield* write('use.py', USE_PY);
        yield* write('tests/test_a.py', testFile('a'));
        yield* write('tests/test_b.py', testFile('b'));
        yield* commit('base');
        yield* git(['checkout', '-q', '-b', 'feature']);
        yield* write('notes.txt', 'one\n');
        yield* commit('feature one');
        yield* write('notes.txt', 'one\ntwo\n');
        yield* commit('feature two');
        yield* write('math_ops.py', EDITED_MATH_PY);
        yield* write('scratch.py', 'def scratch():\n    return 1\n');
        yield* indexer.index({cwd: repo, threadnoteHome: home, sourceOnly: true, vectorPolicy: 'off'});

        // A session with a capture boundary ran one covering test after the last edit; another run has no session.
        yield* writeTestRunSessionBoundary(home, repo, 'session-1');
        yield* recordTestRun(home, repo, 'session-1', {
          runner: 'pytest',
          targets: ['tests/test_a.py'],
          wholeSuite: false,
          exitStatus: 0,
        });
        yield* recordTestRun(home, repo, 'no-boundary', {
          runner: 'pytest',
          targets: ['tests/test_b.py'],
          wholeSuite: false,
          exitStatus: 0,
        });

        const byDefault = report(yield* readPrefinishCheck(config, {cwd: repo, sessionId: 'session-1'}));
        const mainCommit = EffectString.trim((yield* git(['rev-parse', 'main'])).stdout);
        expect(byDefault.base).toEqual({ref: 'main', commit: mainCommit, mergeBase: true});
        expect(byDefault.changedPaths.paths).toEqual(['math_ops.py', 'notes.txt', 'scratch.py']);
        expect(EffectArray.map(byDefault.symbols.entries, symbol => symbol.qualifiedName)).toContain('add');
        expect(EffectArray.map(byDefault.symbols.entries, symbol => symbol.qualifiedName)).not.toContain('sub');
        expect(EffectArray.map(byDefault.callers.sites, site => site.path)).toContain('use.py');
        expect(byDefault.symbolVectors).toBe('absent');
        expect(byDefault.capture).toEqual({state: 'active', unmatchedRuns: 1});
        const tests = new Map(EffectArray.map(byDefault.tests.files, file => [file.path, file]));
        expect(tests.get('tests/test_a.py')).toMatchObject({
          status: 'run',
          exitStatus: 0,
          unproven: 'runner',
          passed: false,
        });
        expect(tests.get('tests/test_b.py')).toMatchObject({status: 'not-run', passed: false});

        const explicit = report(yield* readPrefinishCheck(config, {cwd: repo, base: 'HEAD~1', sessionId: 'session-1'}));
        const previous = EffectString.trim((yield* git(['rev-parse', 'HEAD~1'])).stdout);
        expect(explicit.base).toEqual({ref: 'HEAD~1', commit: previous, mergeBase: false});
        expect(explicit.changedPaths.paths).toEqual(['math_ops.py', 'notes.txt', 'scratch.py']);

        // Without a session id the captured runs never count: every covering test is unknown, never passed.
        const withoutSession = report(yield* readPrefinishCheck(config, {cwd: repo}));
        expect(withoutSession.capture.state).toBe('no-session');
        expect(withoutSession.tests.files.length).toBeGreaterThanOrEqual(2);
        for (const file of withoutSession.tests.files) expect(file).toMatchObject({status: 'unknown', passed: false});

        const missing = yield* readPrefinishCheck(config, {cwd: repo, base: 'no-such-ref'});
        expect(missing).toEqual({unavailable: 'Base "no-such-ref" is not a commit in this repository.'});
        const optionLike = yield* readPrefinishCheck(config, {cwd: repo, base: '--all'});
        expect(optionLike).toEqual({unavailable: 'Base "--all" is not a commit in this repository.'});

        // A whole-suite run passes a file only when the root config that the check reads collects it.
        yield* write('vitest.config.ts', "export default {test: {include: ['tests/test_b.py']}};\n");
        yield* recordTestRun(home, repo, 'session-1', {runner: 'vitest', targets: [], wholeSuite: true, exitStatus: 0});
        const readable = report(yield* readPrefinishCheck(config, {cwd: repo, sessionId: 'session-1'}));
        const suite = new Map(EffectArray.map(readable.tests.files, file => [file.path, file]));
        expect(suite.get('tests/test_b.py')).toMatchObject({status: 'run-in-suite', exitStatus: 0, passed: true});
        expect(suite.get('tests/test_a.py')).toMatchObject({status: 'run', passed: false});
        yield* write('vitest.config.ts', "export default {test: {dir: 'tests', include: ['tests/test_b.py']}};\n");
        yield* recordTestRun(home, repo, 'session-1', {runner: 'vitest', targets: [], wholeSuite: true, exitStatus: 0});
        const testB = Effect.gen(function* () {
          const read = report(yield* readPrefinishCheck(config, {cwd: repo, sessionId: 'session-1'}));
          return EffectArray.findFirst(read.tests.files, file => file.path === 'tests/test_b.py');
        });
        const inferredSuiteRun = {value: {status: 'run-in-suite', unproven: 'config', passed: false}};
        expect(yield* testB).toMatchObject(inferredSuiteRun);

        // A symbolic link, a workspace file or a bunfig that names `test` makes the patterns unread.
        yield* fs.remove(path.join(repo, 'vitest.config.ts'));
        yield* write('real.config.ts', "export default {test: {include: ['tests/test_b.py']}};\n");
        yield* fs.symlink('real.config.ts', path.join(repo, 'vitest.config.ts'));
        yield* recordTestRun(home, repo, 'session-1', {runner: 'vitest', targets: [], wholeSuite: true, exitStatus: 0});
        expect(yield* testB).toMatchObject(inferredSuiteRun);
        yield* fs.remove(path.join(repo, 'vitest.config.ts'));
        yield* write('vitest.config.ts', "export default {test: {include: ['tests/test_b.py']}};\n");
        yield* write('vitest.workspace.ts', 'export default [];\n');
        yield* recordTestRun(home, repo, 'session-1', {runner: 'vitest', targets: [], wholeSuite: true, exitStatus: 0});
        expect(yield* testB).toMatchObject(inferredSuiteRun);
        yield* write('bunfig.toml', 'test.root = "tests"\n');
        yield* recordTestRun(home, repo, 'session-1', {
          runner: 'bun-test',
          targets: [],
          wholeSuite: true,
          exitStatus: 0,
        });
        expect(yield* testB).toMatchObject({value: {...inferredSuiteRun.value, runner: 'bun-test'}});
        yield* fs.remove(path.join(repo, 'bunfig.toml'));
        const userHome = path.join(home, 'user');
        yield* fs.makeDirectory(path.join(userHome, 'xdg'), {recursive: true});
        const withUserHome = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(
              ConfigProvider.ConfigProvider,
              ConfigProvider.fromUnknown({HOME: userHome, XDG_CONFIG_HOME: path.join(userHome, 'xdg')}),
            ),
          );
        // Bun's default patterns do not collect a Python file, so the bun run matches it only when bun is unread.
        expect(yield* withUserHome(testB)).toMatchObject({value: {runner: 'vitest'}});
        yield* fs.writeFileString(path.join(userHome, 'xdg', '.bunfig.toml'), '[test]\nroot = "tests"\n');
        expect(yield* withUserHome(testB)).toMatchObject({value: {...inferredSuiteRun.value, runner: 'bun-test'}});
        // A TOML escape can name the test table without the word `test`.
        yield* fs.remove(path.join(userHome, 'xdg', '.bunfig.toml'));
        yield* write('bunfig.toml', '["te\\u0073t"]\nroot = "tests"\n');
        expect(yield* withUserHome(testB)).toMatchObject({value: {...inferredSuiteRun.value, runner: 'bun-test'}});
        yield* fs.remove(path.join(repo, 'bunfig.toml'));

        // A FIFO in place of the config is unreadable, and the check does not wait for a writer.
        if (process.platform !== 'win32') {
          yield* fs.remove(path.join(repo, 'vitest.workspace.ts'));
          expect(yield* withUserHome(testB)).toMatchObject({value: {runner: 'vitest', passed: true}});
          yield* fs.remove(path.join(repo, 'vitest.config.ts'));
          yield* runCommandEffect('mkfifo', [path.join(repo, 'vitest.config.ts')]);
          expect(yield* withUserHome(testB)).toMatchObject(inferredSuiteRun);
        }
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    120_000,
  );

  it.effect(
    'names unchanged users of the changed symbols and of a declaration that shares a literal, with an older index',
    () =>
      Effect.gen(function* () {
        const indexer = yield* CodeGraphIndexer;
        const {commit, config, home, repo, write} = yield* fixtureRepository;
        const asset = (formatted: string) =>
          EffectArray.join(
            [
              'export const assetMarkerRE = /__APP_ASSET__([a-z]+)__/g;',
              "export const label = 'default asset';",
              'export function neighbour(id: string): string {',
              '  return id;',
              '}',
              'export function formatAsset(id: string): string {',
              `  return ${formatted};`,
              '}',
              "export const describeAsset = (): string => 'default asset';",
              '',
            ],
            '\n',
          );
        yield* write('package.json', '{"name": "app", "type": "module"}\n');
        yield* write('src/asset.ts', asset("'default asset __APP_ASSET__' + id"));
        yield* write(
          'src/css.ts',
          "import {assetMarkerRE} from './asset';\nexport const css = (code: string) => code.replace(assetMarkerRE, '');\n",
        );
        yield* write(
          'src/page.ts',
          "import {formatAsset, label, neighbour} from './asset';\nexport const page = () => formatAsset(neighbour(label));\n",
        );
        // The nested manifest makes the tests another project, so their relative imports stay unresolved in the graph.
        yield* write('src/__tests__/package.json', '{"name": "app-tests", "type": "module"}\n');
        yield* write(
          'src/__tests__/css.spec.ts',
          "import {css} from '../css';\nimport {test} from 'vitest';\ntest('css', () => void css(''));\n",
        );
        yield* commit('base');
        yield* indexer.index({cwd: repo, threadnoteHome: home, sourceOnly: true, vectorPolicy: 'off'});

        const check = Effect.map(readPrefinishCheck(config, {cwd: repo}), report);
        // One added line above moves every span, so the older index cannot describe the file by itself.
        yield* write('src/asset.ts', `// moved\n${asset("'default asset __APP_ASSET__' + id + '__'")}`);
        const changed = yield* check;
        expect(changed.symbols.entries).toEqual([
          {path: 'src/asset.ts', line: 7, kind: 'function', qualifiedName: 'formatAsset'},
        ]);
        expect(changed.callers.sites).toMatchObject([{path: 'src/page.ts'}]);
        expect(changed.outside.files).toBe(1);
        expect(changed.linked.links).toEqual([
          {
            literal: '__APP_ASSET__',
            changed: 'formatAsset',
            path: 'src/asset.ts',
            line: 2,
            qualifiedName: 'assetMarkerRE',
          },
        ]);
        expect(changed.linked.uses.sites).toMatchObject([{path: 'src/css.ts', line: 2, name: 'assetMarkerRE'}]);
        expect(changed.tests.total).toBe(0);
        expect(changed.indirectTests?.files).toEqual([{path: 'src/__tests__/css.spec.ts', via: 'src/css.ts'}]);

        // Ordinary words in two literals are no link.
        yield* write('src/asset.ts', asset("'default asset ' + id"));
        expect((yield* check).linked.links).toEqual([]);

        // A removed declaration is selected from the index and still has its users.
        yield* write('src/asset.ts', EffectString.replace(/export function neighbour[^}]*\}\n/u, '')(asset('id')));
        const removed = yield* check;
        expect(EffectArray.map(removed.symbols.entries, symbol => symbol.qualifiedName)).toContain('neighbour');
        expect(EffectArray.map(removed.symbols.entries, symbol => symbol.qualifiedName)).not.toContain('describeAsset');
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    120_000,
  );
});
