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

describe('context prefinish over a real Git worktree and graph', () => {
  it.effect(
    'states the merge base or an explicit base, includes untracked files, and reports run status per covering test',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const indexer = yield* CodeGraphIndexer;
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
    'selects the graph project from the changed files at the root of a repository with several scopes',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const indexer = yield* CodeGraphIndexer;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-prefinish-scopes-'});
        const repo = path.join(yield* fs.realPath(root), 'repo');
        const home = path.join(root, 'home');
        yield* fs.makeDirectory(home);
        const manifestPath = path.join(home, 'manifest.yaml');
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath,
          user: 'tester',
        };
        const write = (file: string, content: string) =>
          fs
            .makeDirectory(path.dirname(path.join(repo, file)), {recursive: true})
            .pipe(Effect.andThen(fs.writeFileString(path.join(repo, file), content)));
        const git = (args: readonly string[]) => runCommandEffect('git', ['-C', repo, ...args]);
        for (const name of ['alpha', 'beta']) {
          yield* write(`services/${name}/package.json`, JSON.stringify({name: `@fixture/${name}`}));
          yield* write(`services/${name}/index.ts`, `export const ${name} = 1;\n`);
        }
        yield* write('services/alpha/notes.txt', 'one\n');
        yield* write('tools/x.ts', 'export const x = 1;\n');
        yield* write(
          'services/alpha/package.json',
          JSON.stringify({name: '@fixture/alpha', dependencies: {'@fixture/shared': '*'}}),
        );
        yield* write('packages/shared/package.json', JSON.stringify({name: '@fixture/shared'}));
        yield* write('packages/shared/index.ts', 'export const shared = 1;\n');
        yield* write('package.json', JSON.stringify({workspaces: ['services/*', 'packages/*']}));
        yield* git(['init', '-q', '--initial-branch=main']);
        yield* git(['add', '.']);
        yield* git([
          '-c',
          'user.name=Fixture',
          '-c',
          'user.email=fixture@example.invalid',
          '-c',
          'commit.gpgsign=false',
          'commit',
          '-qm',
          'base',
        ]);
        // YAML reads JSON.
        yield* fs.writeFileString(
          manifestPath,
          JSON.stringify({
            version: 1,
            projects: EffectArray.map(['alpha', 'beta'], name => ({
              name,
              path: repo,
              seed: [],
              uri: `threadnote://resources/repos/${name}`,
              graph: {roots: [`services/${name}`], closure: 'dependencies'},
            })),
          }),
        );
        const check = readPrefinishCheck(config, {cwd: repo});

        // No graph exists yet, and none is needed.
        const clean = yield* check;
        expect(report(clean)).toMatchObject({changedPaths: {total: 0}});
        expect(report(clean).project).toBeUndefined();
        expect('text' in clean ? clean.text : '').toContain('there is nothing to check');

        yield* write('tools/x.ts', 'export const x = 2;\n');
        const none = yield* check.pipe(Effect.flip);
        expect(none).toMatchObject({_tag: 'CodeGraphScopeRoutingError', projects: [{name: 'alpha'}, {name: 'beta'}]});
        expect(String(none)).toContain('No project root contains the changed files: tools/x.ts.');

        yield* write('services/alpha/index.ts', 'export const alpha = 2;\n');
        yield* fs.remove(path.join(repo, 'services/alpha/notes.txt'));
        yield* write('packages/shared/index.ts', 'export const shared = 2;\n');

        // A check without a graph still names the project that it chose.
        expect(yield* check).toMatchObject({
          project: 'alpha',
          unavailable: expect.stringContaining('Project: alpha — selected from changed file services/alpha/'),
        });
        yield* indexer.index({
          cwd: repo,
          threadnoteHome: home,
          project: {
            uri: 'threadnote://resources/repos/alpha',
            graph: {roots: ['services/alpha'], closure: 'dependencies'},
          },
          sourceOnly: true,
          vectorPolicy: 'off',
        });
        const one = yield* check;
        expect(report(one)).toMatchObject({
          project: 'alpha',
          projectSelection: {project: 'alpha', selectedFrom: 'changed-file'},
          changedPaths: {total: 4},
          // The deleted text file is in the scope, so only the tool is not covered.
          notCovered: {total: 1, omitted: 0, paths: ['tools/x.ts']},
          // Beta can use the shared file too, so the check names the command for it.
          dependencies: {total: 1, omitted: 0, paths: ['packages/shared/index.ts']},
          otherProjects: {
            total: 1,
            omitted: 0,
            commands: [`threadnote context prefinish --cwd ${repo} --project beta`],
          },
          symbols: {total: 2},
        });
        const nested = report(yield* readPrefinishCheck(config, {cwd: path.join(repo, 'services/alpha')}));
        expect(nested).toMatchObject({project: 'alpha', notCovered: {total: 1}});
        expect(nested.projectSelection).toBeUndefined();

        yield* write('services/beta/index.ts', 'export const beta = 2;\n');
        const several = yield* check.pipe(Effect.flip);
        expect(several).toMatchObject({_tag: 'CodeGraphScopeRoutingError', candidates: ['alpha', 'beta']});
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    120_000,
  );
});
