import {Array as EffectArray} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {describe, expect, it} from '@effect/vitest';
import {ConfigProvider, Effect, FileSystem, Path} from 'effect';
import {TestClock} from 'effect/testing';
import {CodeGraphIndexer} from '@threadnote/graph/indexer';
import {readChangedDeclarations} from '@threadnote/graph/query/changed_declarations';
import {CodeGraphStore} from '@threadnote/graph/store';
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

/** Files with their base and current content; a name has the extension when it is not `.ts`. */
const FORMATTED: Readonly<Record<string, readonly [string, string]>> = {
  quotes: [`export const a = ['it\\'s', "b", 'say "x"'];\n`, `export const a = ["it's", 'b', "say \\"x\\""];\n`],
  semicolons: ['export const a = () => {\n  b();\n  c();\n};\n', 'export const a = () => {\n\tb()\n\tc()\n}\n'],
  arguments: ['export const a = b(1, [2, 3]);\n', 'export const a = b(\n  1,\n  [\n    2,\n    3,\n  ],\n);\n'],
  union: ["export type A = 'a' | 'b' | (C & D);\n", 'export type A =\n  | "a"\n  | "b"\n  | (C & D)\n'],
  arrow: ['export const a = b.map(x => async y => x);\n', 'export const a = b.map((x) => async (y) => x)\n'],
  member: [
    'export class A {\n  /**\n   * Text.\n   */\n  b(c: {d: 1; e: 2}) {\n    return c; // end\n  }\n}\n',
    'export class A {\n    /**\n     * Text.\n     */\n    b(\n        c: { d: 1, e: 2 },\n    ) {\n        return c // end\n    }\n}\n',
  ],
  'markup.tsx': [
    "export const A = () => <a b='c'><i /> {d}</a>;\n",
    'export const A = () => <a b="c">\n  <i /> {d}\n</a>\n',
  ],
  listed: ["const a = 'x';\nexport {a, b};\n", 'const a = "x"\nexport {\n  a,\n  b,\n}\n'],
  commentAfter: [
    'export const a = () => {\n  b(); // c\n  d([\n    1, // e\n    2 // f\n  ]);\n}; // g\n',
    'export const a = () => {\n    b() // c\n    d([\n        1, // e\n        2, // f\n    ])\n} // g',
  ],
};
const EDITED: Readonly<Record<string, readonly [string, string]>> = {
  string: ["export const a = 'b';\n", "export const a = 'b;';\n"],
  stringSpace: ["export const a = 'b c';\n", "export const a = 'b  c';\n"],
  escape: ["export const a = '\\n';\n", "export const a = 'n';\n"],
  template: ['export const a = `b\n  ${c}`;\n', 'export const a = `b\n    ${c}`;\n'],
  regex: ['export const a = /b c/;\n', 'export const a = /b  c/;\n'],
  returned: ['export function a() {\n  return b;\n}\n', 'export function a() {\n  return\n  b;\n}\n'],
  called: ['export function a() {\n  b;\n  (c);\n}\n', 'export function a() {\n  b\n  (c);\n}\n'],
  header: ['export function a() {\n  for (b; ; ) c();\n}\n', 'export function a() {\n  for (; b; ) c();\n}\n'],
  hole: ['export const a = [b, ,];\n', 'export const a = [b];\n'],
  grouping: ['export const a = (b + c) * d;\n', 'export const a = b + c * d;\n'],
  operator: ['export const a = b | c;\n', 'export const a = b || c;\n'],
  comment: ['export const a = [\n  b, // c d\n];\n', 'export const a = [\n  b, // c  d\n];\n'],
  'commentParenthesis.js': ['export const a = /** @type {X} */ (y);\n', 'export const a = (/** @type {X} */ y);\n'],
  commentJoined: [
    'export function a() {\n  /* @ts-ignore */\n  f(1);\n}\n',
    'export function a() {\n  /* @ts-ignore */ f(1);\n}\n',
  ],
  commentOwnLine: [
    'export function a() {\n  b(); // eslint-disable-line\n}\n',
    'export function a() {\n  b();\n  // eslint-disable-line\n}\n',
  ],
  commentPure: ['export const a = b(/* @__PURE__ */ c());\n', 'export const a = b/* @__PURE__ */(c());\n'],
  identifier: ['export const a = b;\n', 'export const a = c;\n'],
  neighbour: ['export const a = 1;\nexport const b = [c];\n', 'export const a = 2\nexport const b = [\n  c,\n]\n'],
  'text.tsx': ['export const A = () => <a>b {c}</a>;\n', 'export const A = () => <a>b{c}</a>;\n'],
  'indent.py': ['def a():\n    if b:\n        c()\n    d()\n', 'def a():\n    if b:\n        c()\n        d()\n'],
};

describe('context prefinish over a real Git worktree and graph', () => {
  it.effect(
    'does not call a formatted declaration changed, but every other difference',
    () =>
      Effect.gen(function* () {
        const {commit, repo, write} = yield* fixtureRepository;
        const files = EffectArray.map(
          [...EffectRecord.toEntries(FORMATTED), ...EffectRecord.toEntries(EDITED)],
          ([name, texts]) => ({name, path: EffectString.includes('.')(name) ? name : `${name}.ts`, texts}),
        );
        for (const {path, texts} of files) yield* write(path, texts[0]);
        yield* commit('base');
        for (const {path, texts} of files) yield* write(path, texts[1]);
        const result = yield* readChangedDeclarations({
          baseCommit: 'HEAD',
          paths: EffectArray.map(files, file => file.path),
          repoRoot: repo,
        });
        const changed = EffectArray.filter(files, ({path}) => {
          const file = result.get(path);
          expect(file, path).toMatchObject({parses: true, state: 'compared', truncated: false});
          return file?.state === 'compared' && file.changed.length > 0;
        });
        expect(EffectArray.map(changed, file => file.name)).toEqual(EffectRecord.keys(EDITED));
        // A formatted export list is no change outside the declarations, and one real edit does not affect its neighbour.
        expect(result.get('listed.ts')).toMatchObject({outsideChanged: false});
        expect(result.get('neighbour.ts')).toMatchObject({changed: [{symbol: {qualifiedName: 'a'}}]});
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    30_000,
  );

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
    'selects the graph project from the changed files at the root of a repository with several scopes',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const indexer = yield* CodeGraphIndexer;
        const {commit, config, git, home, repo, write} = yield* fixtureRepository;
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
        yield* commit('base');
        // YAML reads JSON.
        yield* fs.writeFileString(
          config.manifestPath,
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
        const unknown = yield* readPrefinishCheck(config, {cwd: repo, project: 'nosuch'}).pipe(Effect.flip);
        expect(String(unknown)).toContain('No configured graph project named "nosuch"');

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
          dependencies: {total: 1, omitted: 0, paths: ['packages/shared/index.ts']},
          otherProjects: {total: 1, omitted: 0, names: ['beta']},
          // Three values, and the document and section of the deleted text file.
          symbols: {total: 5},
          // Only the text file: the mark of the uncovered file already says that its users were not checked.
          warnings: [expect.stringMatching(/^2 changed symbol\(s\) are not in the graph index/u)],
        });
        const text = 'text' in one ? one.text : '';
        expect(text).toContain('- tools/x.ts [not covered]: ');
        expect(text).toContain('- packages/shared/index.ts [dependency]: ');
        const nested = report(yield* readPrefinishCheck(config, {cwd: path.join(repo, 'services/alpha')}));
        expect(nested).toMatchObject({project: 'alpha', notCovered: {total: 1}});
        expect(nested.projectSelection).toBeUndefined();

        // A change inside the project's own roots can still have users in another project.
        for (const file of ['tools/x.ts', 'packages/shared/index.ts']) yield* git(['checkout', '-q', '--', file]);
        const inside = yield* check;
        expect(report(inside)).toMatchObject({notCovered: {total: 0}, dependencies: {total: 0}});
        const insideText = 'text' in inside ? inside.text : '';
        expect(insideText).toContain('was found in an unchanged file in project alpha;');
        expect(insideText).toContain('Not checked: 1 other project(s) can also use these files: beta;');

        yield* write('services/beta/index.ts', 'export const beta = 2;\n');
        const several = yield* check.pipe(Effect.flip);
        expect(several).toMatchObject({_tag: 'CodeGraphScopeRoutingError', candidates: ['alpha', 'beta']});
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    120_000,
  );

  it.effect(
    'names unchanged users of the changed symbols and of a declaration that shares a literal, with an older index',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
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
        // The nested manifest makes the tests another project that declares no dependency on the app.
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
        expect(changed.outsideFiles).toBe(1);
        expect(changed.linked).toMatchObject([
          {
            literal: '__APP_ASSET__',
            changed: 'formatAsset',
            path: 'src/asset.ts',
            line: 2,
            qualifiedName: 'assetMarkerRE',
            files: 1,
            uses: {sites: [{path: 'src/css.ts', line: 2, name: 'assetMarkerRE'}]},
          },
        ]);
        expect(changed.tests.total).toBe(0);
        expect(changed.indirectTests?.files).toEqual([{path: 'src/__tests__/css.spec.ts', via: 'src/css.ts'}]);

        // Ordinary words in two literals are no link.
        yield* write('src/asset.ts', asset("'default asset ' + id"));
        expect((yield* check).linked).toEqual([]);

        // A test that the diff changes or deletes is not offered as an indirect test.
        yield* write('src/asset.ts', asset("'default asset __APP_ASSET__' + id + '__'"));
        yield* fs.remove(path.join(repo, 'src/__tests__/css.spec.ts'));
        expect((yield* check).indirectTests).toBeUndefined();
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    120_000,
  );

  it.effect(
    'compares declarations with the base commit, whatever the index describes, and shows each literal link on its own',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const indexer = yield* CodeGraphIndexer;
        const {commit, config, git, home, repo, write} = yield* fixtureRepository;
        const index = indexer.index({cwd: repo, threadnoteHome: home, sourceOnly: true, vectorPolicy: 'off'});
        const check = Effect.map(readPrefinishCheck(config, {cwd: repo}), report);
        const lines = (...text: readonly string[]) => `${EffectArray.join(text, '\n')}\n`;
        const fn = (name: string, body = 'return 1;') => lines(`export function ${name}() {`, `  ${body}`, '}');
        const many = (first: string) =>
          lines(
            ...EffectArray.map(
              EffectArray.range(0, 600),
              item => `export const item${item} = ${item === 0 ? first : item};`,
            ),
          );
        const overloads = (body: string) =>
          lines(
            'export function over(a: string): string;',
            'export function over(a: number): number;',
            'export function over(a: string | number) {',
            `  ${body}`,
            '}',
          );
        const links = (first: string, second: string) =>
          lines(
            'export const firstMarkRE = /__FIRST_MARK__/g;',
            'export const secondMarkRE = /__SECOND_MARK__/g;',
            'export function writeMarks() {',
            `  return '${first}__FIRST_MARK__' + '${second}__SECOND_MARK__';`,
            '}',
          );
        const importing = (from: string, name: string, use = `use(${name})`) =>
          `import {${name}} from '${from}';\nexport const value = () => ${use};\n`;

        yield* write('package.json', '{"name": "app", "type": "module"}\n');
        yield* write('src/over.ts', overloads('return a;'));
        yield* write('src/use_over.ts', importing('./over', 'over', "over('a')"));
        yield* write('src/order.ts', `${fn('alpha')}\n${fn('beta')}\n${fn('gamma')}`);
        yield* write('src/use_order.ts', importing('./order', 'beta', 'beta()'));
        yield* write('src/gone.ts', fn('gone'));
        yield* write('src/use_gone.ts', importing('./gone', 'gone', 'gone()'));
        yield* write('src/tag.ts', `${fn('early')}${fn('tag')}`);
        yield* write('src/broken.ts', `${fn('one')}\n${fn('two')}\n${fn('three')}`);
        yield* write('src/many.ts', many('0'));
        yield* write('src/marks.ts', links('', ''));
        for (const item of EffectArray.range(1, 5))
          yield* write(`src/first${item}.ts`, importing('./marks', 'firstMarkRE', "'x'.replace(firstMarkRE, '')"));
        yield* write('src/second.ts', importing('./marks', 'secondMarkRE', "'x'.replace(secondMarkRE, '')"));
        // `../src/css` names the file `css.ts`, not the directory, and never the Python file.
        yield* write('src/css.ts', fn('cssFile'));
        yield* write('src/css/index.ts', fn('cssIndex'));
        yield* write('src/css.py', 'def css_module():\n    return 1\n');
        yield* write('src/lines.ts', `// \u2028\u2028\u2028\n${fn('drifted')}${fn('edited')}${fn('last')}`);
        const listed = (comment: string, names: string, imported = 'gamma') =>
          lines(
            'import {',
            `  ${imported},`,
            "} from './order';",
            `/* ${comment}`,
            '   comment */',
            'const inner = 1;',
            'const other = 2;',
            `export {${names}};`,
          );
        yield* write('src/listed.ts', listed('old', 'inner, other'));
        yield* write('src/pack/__init__.py', 'from .x import y\n');
        yield* write('src/uncached.ts', fn('uncached'));
        yield* write('src/nul.ts', "export const nul = '\0';\n");
        yield* write('src/image.png', 'PNG\0');
        const fortran = (name: string) =>
          lines('#include "x.h"', 'subroutine one', 'end subroutine', `subroutine ${name}`, 'end subroutine');
        yield* write('src/solver.F90', fortran('two'));
        yield* write('test/package.json', '{"name": "app-tests", "type": "module"}\n');
        yield* write('test/css.spec.ts', "import {cssFile} from '../src/css';\ncssFile();\n");
        yield* commit('base');
        yield* index;

        const symbolsOf = (read: PrefinishReport) =>
          EffectArray.map(
            read.symbols.entries,
            symbol =>
              `${EffectString.replace('src/', '')(symbol.path)} ${symbol.qualifiedName}:${symbol.line}${symbol.removed === true ? ' removed' : ''}`,
          );

        yield* write('src/over.ts', overloads('return a ?? 0;'));
        yield* write('src/order.ts', `${fn('alpha')}\n${fn('gamma')}`);
        yield* fs.remove(path.join(repo, 'src/gone.ts'));
        yield* write('src/tag.ts', fn('tag'));
        yield* write('src/broken.ts', `${fn('one')}\nexport function two() {\n  return {;\n\n${fn('three')}`);
        const expected = [
          'broken.ts two:5',
          'gone.ts gone:1 removed',
          'order.ts beta:5 removed',
          'over.ts over:3',
          'tag.ts early:1 removed',
        ];
        const older = yield* check;
        expect(symbolsOf(older)).toEqual(expected);
        expect(EffectArray.map(older.callers.sites, site => site.path)).toEqual([
          'src/use_gone.ts',
          'src/use_order.ts',
          'src/use_over.ts',
        ]);
        expect(older.warnings).toContainEqual(expect.stringContaining('have syntax errors'));

        // The index describes an edit that was discarded later, and no longer the removed declarations.
        yield* write('src/order.ts', `${fn('alpha')}\n${fn('gamma')}${fn('discarded')}`);
        yield* index;
        yield* write('src/order.ts', `${fn('alpha')}\n${fn('gamma')}`);
        const newer = yield* check;
        expect(symbolsOf(newer)).toEqual(expected);
        expect(EffectArray.map(newer.callers.sites, site => site.path)).toContain('src/use_over.ts');
        expect(newer.warnings).toContainEqual(expect.stringContaining('are not in the graph index'));

        // Symbols that the index does not know cost only a bounded number of single reads.
        const store = yield* CodeGraphStore;
        let reads = 0;
        const added = lines(...EffectArray.map(EffectArray.range(1, 300), item => `export const added${item} = 1;`));
        yield* write('src/many.ts', `${added}${many('0')}`);
        const bounded = yield* check.pipe(
          Effect.provideService(CodeGraphStore, {
            ...store,
            findSymbolsByPathAndName: (...request) => {
              reads += 1;
              return store.findSymbolsByPathAndName(...request);
            },
          }),
        );
        expect(reads).toBeGreaterThan(0);
        expect(reads).toBeLessThanOrEqual(200);
        expect(bounded.warnings).toContainEqual(expect.stringContaining('were not looked up'));

        // Two links keep their own counts, and a file over the declaration limit gives the warning.
        yield* write('src/marks.ts', links('a ', 'b '));
        yield* write('src/many.ts', many('-1'));
        const linked = yield* check;
        expect(EffectArray.map(linked.linked, link => [link.qualifiedName, link.files, link.uses.total])).toEqual([
          ['firstMarkRE', 5, 5],
          ['secondMarkRE', 1, 1],
        ]);
        expect(linked.linked[1]?.uses.sites).toMatchObject([{path: 'src/second.ts', name: 'secondMarkRE'}]);
        expect(linked.warnings).toContainEqual(expect.stringContaining('have 500 or more declarations'));

        // Only different source lines of a declaration count: not where it is, nor how Git groups the changed lines.
        for (const file of ['over', 'order', 'gone', 'tag', 'broken', 'many', 'marks'])
          yield* git(['checkout', '--', `src/${file}.ts`]);
        yield* git(['config', 'diff.interHunkContext', '20']);
        yield* git(['rm', '-q', '--cached', 'src/uncached.ts']);
        yield* write(
          'src/lines.ts',
          `// \u2028\u2028\u2028\n${fn('drifted', 'return 2;')}${fn('edited')}${EffectString.replace('export ', '')(fn('last'))}`,
        );
        yield* write(
          'src/order.ts',
          EffectString.replaceAll('\n', '\r\n')(`${fn('gamma')}\n${fn('alpha')}\n${fn('beta')}`),
        );
        yield* write('src/solver.F90', fortran('twoo'));
        yield* write('src/nul.ts', "export const nul = '\0 ';\n");
        yield* write('src/image.png', 'PNG\0\0');
        const text = yield* check;
        expect(symbolsOf(text)).toEqual([
          'lines.ts drifted:5',
          'lines.ts last:11',
          'solver.F90 two:4 removed',
          'solver.F90 twoo:4',
        ]);
        expect(EffectArray.filter(text.warnings, EffectString.includes('syntax errors'))).toEqual([]);
        expect(EffectArray.filter(text.warnings, EffectString.includes('could not be compared'))).toEqual([
          '1 changed source file(s) could not be compared, and the graph has no declarations for them: binary content.',
        ]);
        yield* git(['reset', '-q', '--hard']);

        // A change of only the export list has no changed symbol, but its users are not proven absent.
        yield* write('src/listed.ts', listed('new', 'inner, other'));
        const commented = yield* check;
        expect(commented.warnings).toEqual([]);
        yield* write('src/listed.ts', listed('old', 'inner, other', 'alpha,\n  beta'));
        const imported = yield* check;
        expect(imported.warnings).toEqual([]);
        yield* write('src/listed.ts', `${listed('old', 'inner, other')}export {alpha} from './order';\n`);
        const reexported = yield* check;
        expect(reexported.warnings).toContainEqual(expect.stringContaining('outside the listed declarations'));
        yield* git(['reset', '-q', '--hard']);
        yield* write('src/pack/__init__.py', 'from .x import y, z\n');
        const packaged = yield* check;
        expect(packaged.warnings).toContainEqual(expect.stringContaining('outside the listed declarations'));
        yield* git(['reset', '-q', '--hard']);
        yield* write('src/listed.ts', listed('old', 'inner'));
        const exported = yield* readPrefinishCheck(config, {cwd: repo});
        expect(report(exported).symbols.total).toBe(0);
        expect(report(exported).warnings).toContainEqual(
          expect.stringContaining('1 changed file(s) also changed outside the listed declarations'),
        );
        expect('text' in exported ? exported.text : '').toContain('this does not prove that there is none');
        yield* git(['reset', '-q', '--hard']);

        // The specifier of the test names another file than the changed ones.
        yield* write('src/css/index.ts', fn('cssIndex', 'return 2;'));
        yield* write('src/css.py', 'def css_module():\n    return 2\n');
        const css = yield* check;
        expect(symbolsOf(css)).toEqual(['css.py css_module:1', 'css/index.ts cssIndex:1']);
        expect(css.tests.total).toBe(0);
        expect(css.indirectTests).toBeUndefined();
        yield* write('src/css.ts', fn('cssFile', 'return 2;'));
        // The call in the other project resolves, so this is a direct test.
        const called = yield* check;
        expect(called.tests.files).toMatchObject([{path: 'test/css.spec.ts'}]);
        expect(called.indirectTests).toBeUndefined();
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    120_000,
  );
});
