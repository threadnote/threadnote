import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect, it} from '@effect/vitest';
import {Clock, Deferred, Effect, Fiber, FileSystem, Option, Path} from 'effect';
import {TestClock} from 'effect/testing';
import {CodeGraphIndexer} from '@threadnote/graph/indexer';
import {CodeGraphLanguagePackRegistry} from '@threadnote/graph/languages/registry';
import {CommandExecutor, CommandTimedOut, runCommandEffect} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {markSessionBaseline} from '../../src/context_check/session_baseline.js';
import {readSessionStopMessage} from '../../src/context_check/stop_check.js';
import {withProductionLogging} from '../../src/effect/production_log.js';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {openTestRunSessionFiles} from '../../src/test_runs/store.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const asset = (suffix: string, pattern = '__FIX_ASSET__') =>
  `export const assetUrlRE = /${pattern}/g;\nexport function formatBuiltAsset(id: string) {\n  return \`__FIX_ASSET__\${id}${suffix}\`;\n}\n`;
const user = (name: string, comment = '') =>
  `import {assetUrlRE} from './asset';\n${comment}export const ${name} = (code: string) => code.replace(assetUrlRE, 'x');\n`;

const manyPaths = EffectArray.join(
  EffectArray.makeBy(2_001, index => `file-${index}`),
  '\0',
);

/** A committed repository on `main` where `css.ts` and `html.ts` in the folder use the pattern of `asset.ts`. */
const fixtureRepository = (folder: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-stop-check-'}));
    const repo = path.join(root, 'repo');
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
    const settings = [
      'user.name=Fixture',
      'user.email=fixture@example.invalid',
      'core.hooksPath=/dev/null',
      'commit.gpgsign=false',
    ];
    const system = yield* SystemInfo;
    const gitWith = (env: NodeJS.ProcessEnv, args: readonly string[]) =>
      runCommandEffect('git', ['-C', repo, ...EffectArray.flatMap(settings, value => ['-c', value]), ...args], {
        env: {...system.environment(), ...env},
      });
    const git = (...args: readonly string[]) => gitWith({}, args);
    const commit = Effect.andThen(git('add', '.'), git('commit', '-qm', 'change'));
    const commitAt = (date: string) => gitWith({GIT_COMMITTER_DATE: date}, ['commit', '-qam', 'dated']);
    yield* git('init', '-q', '--initial-branch=main');
    yield* write(`${folder}/asset.ts`, asset(''));
    yield* write(`${folder}/css.ts`, user('css'));
    yield* write(`${folder}/html.ts`, user('html'));
    yield* write('README.md', '# Fixture\n');
    const start = (sessionId: string) => markSessionBaseline(home, {cwd: repo, sessionId});
    const stop = (sessionId: string) => readSessionStopMessage(config, {cwd: repo, sessionId});
    return {commit, commitAt, config, fs, git, home, path, repo, start, stop, write};
  });

describe('stop check over a real Git worktree and graph', () => {
  it.effect(
    'names only users that did not change since the session start, and stays silent in every doubtful case',
    () =>
      Effect.gen(function* () {
        const {commit, commitAt, fs, git, home, path, repo, start, stop, write} = yield* fixtureRepository('src');
        yield* commit;
        const indexer = yield* CodeGraphIndexer;
        yield* indexer.index({cwd: repo, threadnoteHome: home, sourceOnly: true, vectorPolicy: 'off'});

        // The configuration of the repository changes no output, and its hooks do not run, also when Git refreshes the index.
        const marker = path.join(home, 'hook-ran');
        yield* git('config', 'grep.lineNumber', 'true');
        yield* git('config', 'core.hooksPath', '.git/hooks');
        yield* fs.makeDirectory(path.join(repo, '.git/hooks'), {recursive: true});
        yield* fs.writeFileString(
          path.join(repo, '.git/hooks/post-index-change'),
          `#!/bin/sh\necho ran > '${marker}'\n`,
        );
        yield* fs.chmod(path.join(repo, '.git/hooks/post-index-change'), 0o755);
        const touch = fs.utimes(path.join(repo, 'src/html.ts'), 1_000, 1_000);

        // Only TypeScript sources are extracted: any other extractor would end the check here.
        const registry = yield* CodeGraphLanguagePackRegistry;
        yield* touch;
        yield* start('documents');
        expect(yield* fs.exists(marker)).toBe(false);
        yield* write('src/asset.ts', asset('__'));
        yield* write('README.md', '# Changed\n');
        // Codex and Cursor call this at every prompt. The edit is not older work.
        yield* start('documents');
        const message = yield* stop('documents').pipe(
          Effect.provideService(CodeGraphLanguagePackRegistry, {
            ...registry,
            extractRawFile: () => Effect.die('extracted a document'),
          }),
        );
        expect(message).toContain('- "src/css.ts":2\n- "src/html.ts":2\n');
        yield* git('checkout', '-q', '--', '.');

        // A user that was dirty at the start, or that the session edits, shows that the link is known.
        yield* write('src/css.ts', user('css', '// adapted\n'));
        yield* start('dirty-user');
        yield* write('src/asset.ts', asset('__'));
        expect(yield* stop('dirty-user')).toBeUndefined();

        // A source that was dirty at the start is not a change since the start.
        yield* git('checkout', '-q', '--', 'src/css.ts');
        yield* start('dirty-source');
        yield* write('src/asset.ts', asset('___'));
        expect(yield* stop('dirty-source')).toBeUndefined();
        yield* git('checkout', '-q', '--', '.');

        // A long declaration that mentions the text, long only before the change.
        const filler = EffectString.repeat(100)('\n  // filler');
        yield* write('src/asset.ts', EffectString.replace('{\n', `{${filler}\n`)(asset('')));
        yield* commit;
        yield* start('long');
        yield* write('src/asset.ts', asset('_'));
        expect(yield* stop('long')).toBeUndefined();
        yield* commit;

        // Commits of the session on the default branch: they change the users, or the linked declaration.
        yield* start('landed-users');
        yield* write('src/asset.ts', asset('__'));
        yield* write('src/css.ts', user('css', '// adapted\n'));
        yield* commit;
        yield* write('src/asset.ts', asset('___'));
        expect(yield* stop('landed-users')).toBeUndefined();
        yield* commit;
        yield* start('landed-pattern');
        yield* write('src/asset.ts', asset('___', '__FIX_ASSET__\\d'));
        yield* commit;
        yield* write('src/asset.ts', asset('_', '__FIX_ASSET__\\d'));
        expect(yield* stop('landed-pattern')).toBeUndefined();
        yield* git('checkout', '-q', '--', '.');

        // A user that changed after the index run is named with its current line.
        yield* start('committed');
        yield* git('checkout', '-q', '-b', 'own');
        yield* write('src/asset.ts', asset('_____', '__FIX_ASSET__\\d'));
        yield* commit;
        expect(yield* stop('committed')).toContain('- "src/css.ts":3\n- "src/html.ts":2\n');

        // A commit from before the start, on a branch that the session checks out, is not its change.
        yield* git('checkout', '-q', '-b', 'older', 'main');
        yield* write('src/asset.ts', asset('______', '__FIX_ASSET__\\d'));
        yield* commitAt('2020-01-01T00:00:00Z');
        yield* git('checkout', '-q', 'main');
        yield* start('switched');
        yield* git('checkout', '-q', 'older');
        expect(yield* stop('switched')).toBeUndefined();

        // One check with a Git timeout is forgiven. After the second the session stays silent, also when Git is fast.
        yield* git('checkout', '-q', 'main');
        yield* start('slow');
        yield* start('slow-once');
        yield* write('src/asset.ts', asset('__', '__FIX_ASSET__\\d'));
        const executor = yield* CommandExecutor;
        const commands: string[] = [];
        const slowStop = (sessionId: string) =>
          stop(sessionId).pipe(
            Effect.provideService(CommandExecutor, {
              ...executor,
              // Both concurrent reads of the changed paths time out, which counts once.
              execute: (executable, args, options) => {
                commands.push(EffectArray.join(args, ' '));
                return args.includes('diff') || args.includes('ls-files')
                  ? CommandTimedOut.make({args, executable, message: 'timed out', timeoutMs: 2_000})
                  : executor.execute(executable, args, options);
              },
            }),
          );
        expect(yield* slowStop('slow-once')).toBeUndefined();
        expect(yield* stop('slow-once')).toContain('- "src/css.ts":3');
        expect(yield* slowStop('slow')).toBeUndefined();
        expect(yield* slowStop('slow')).toBeUndefined();
        const before = commands.length;
        expect(yield* slowStop('slow')).toBeUndefined();
        expect(commands).toHaveLength(before);
        expect(yield* stop('slow')).toBeUndefined();
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    120_000,
  );

  it.effect.each([
    [
      'a Git timeout',
      'timed-out',
      CommandTimedOut.make({args: [], executable: 'git', message: 'timed out', timeoutMs: 2_000}),
    ],
    ['the total time limit', 'timed-out', Effect.never],
    ['too many dirty paths', 'unavailable', Effect.succeed({exitCode: 0, stderr: '', stdout: manyPaths})],
    ['a clean worktree', 'success', Effect.succeed({exitCode: 0, stderr: '', stdout: ''})],
  ] as const)(
    'runs Git for a baseline only once, and logs its outcome once: %s',
    ([, outcome, answer]) =>
      Effect.gen(function* () {
        const {commit, fs, home, path, start, stop} = yield* fixtureRepository('src');
        yield* commit;
        yield* fs.writeFileString(path.join(home, 'layout.json'), '{"createdBy":"threadnote","version":2}\n', {
          mode: 0o600,
        });
        const executor = yield* CommandExecutor;
        const commands: string[] = [];
        const prompt = withProductionLogging(
          home,
          {component: 'cli', operation: 'session-start-hook'},
          start('session'),
        ).pipe(
          Effect.provideService(CommandExecutor, {
            ...executor,
            execute: (executable, args, options) => {
              commands.push(EffectArray.join(args, ' '));
              return args.includes('diff') ? answer : executor.execute(executable, args, options);
            },
          }),
        );
        yield* prompt;
        const first = commands.length;
        expect(first).toBeGreaterThan(0);
        yield* prompt;
        expect(commands).toHaveLength(first);
        expect(yield* stop('session')).toBeUndefined();

        const log = EffectString.split('\n')(
          EffectString.trim(yield* fs.readFileString(path.join(home, 'logs', 'threadnote.log'))),
        );
        const timings = EffectArray.flatMap(log, line => {
          const entry: {readonly phaseTimings?: readonly unknown[]} = JSON.parse(line);
          return entry.phaseTimings ?? [];
        });
        expect(timings).toEqual([expect.objectContaining({outcome, phase: 'hook.session-baseline'})]);
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    30_000,
  );

  it.effect(
    'reads no file of a copied checkout that keeps the size and the modification time',
    () =>
      Effect.gen(function* () {
        const {commit, fs, path, repo, start, write} = yield* fixtureRepository('src');
        const old = (file: string) => fs.utimes(path.join(repo, file), 1_000, 1_000);
        for (const file of ['src/asset.ts', 'src/css.ts']) yield* old(file);
        yield* commit;
        // A new inode and change time, as in a copy. The other text shows whether Git reads the file.
        for (const [file, content] of [
          ['src/asset.ts', EffectString.replace('return', 'RETURN')(asset(''))],
          ['src/css.ts', user('css', '// longer\n')],
        ] as const) {
          yield* fs.remove(path.join(repo, file));
          yield* write(file, content);
          yield* old(file);
        }
        const executor = yield* CommandExecutor;
        const listed: string[] = [];
        yield* start('session').pipe(
          Effect.provideService(CommandExecutor, {
            ...executor,
            execute: (executable, args, options) =>
              executor
                .execute(executable, args, options)
                .pipe(
                  Effect.tap(({stdout}) =>
                    Effect.sync(() => args.includes('diff') && listed.push(...EffectString.split('\0')(stdout))),
                  ),
                ),
          }),
        );
        expect(EffectArray.filter(listed, EffectString.isNonEmpty)).toEqual(['src/css.ts']);
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    30_000,
  );

  it.effect(
    'tries the baseline again after a prompt without a commit and after an interrupted prompt',
    () =>
      Effect.gen(function* () {
        const {commit, home, repo, start, stop, write} = yield* fixtureRepository('src');
        yield* start('session');
        yield* commit;
        yield* (yield* CodeGraphIndexer).index({
          cwd: repo,
          threadnoteHome: home,
          sourceOnly: true,
          vectorPolicy: 'off',
        });

        const executor = yield* CommandExecutor;
        const running = yield* Deferred.make<void>();
        const prompt = yield* start('session').pipe(
          Effect.provideService(CommandExecutor, {
            ...executor,
            execute: (executable, args, options) =>
              args.includes('diff')
                ? Effect.andThen(Deferred.succeed(running, undefined), Effect.never)
                : executor.execute(executable, args, options),
          }),
          Effect.forkChild,
        );
        yield* Deferred.await(running);
        yield* Fiber.interrupt(prompt);

        yield* start('session');
        yield* write('src/asset.ts', asset('__'));
        expect(yield* stop('session')).toContain('- "src/css.ts":2');
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    60_000,
  );

  it.effect(
    'keeps the files of a session that is still used from expiring',
    () =>
      Effect.gen(function* () {
        const {commit, fs, home, path, repo, start} = yield* fixtureRepository('src');
        yield* commit;
        yield* start('baseline');
        yield* (yield* openTestRunSessionFiles(home, repo, 'silent', 'create')).write('silent', {});
        const store = path.join(home, 'test-runs');
        const files = EffectArray.filter(
          yield* fs.readDirectory(store, {recursive: true}),
          EffectString.includes('prefinish-'),
        );
        expect(files).toHaveLength(2);
        const now = yield* Clock.currentTimeMillis;
        const sixDaysAgo = now / 1_000 - 6 * 24 * 60 * 60;
        yield* Effect.forEach(files, file => fs.utimes(path.join(store, file), sixDaysAgo, sixDaysAgo));
        yield* start('baseline');
        yield* start('silent');
        for (const file of files) {
          const {mtime} = yield* fs.stat(path.join(store, file));
          expect(Option.getOrThrow(mtime).getTime()).toBeGreaterThan(now - 60_000);
        }
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    30_000,
  );

  it.effect(
    'reads the one project that contains the changes, and chooses none when they are in several',
    () =>
      Effect.gen(function* () {
        const {commit, config, fs, home, repo, start, stop, write} = yield* fixtureRepository('services/alpha');
        yield* write('services/beta/index.ts', 'export const beta = 1;\n');
        yield* write('package.json', JSON.stringify({workspaces: ['services/*']}));
        for (const name of ['alpha', 'beta'])
          yield* write(`services/${name}/package.json`, JSON.stringify({name: `@fixture/${name}`}));
        yield* commit;
        const graph = (name: string) => ({roots: [`services/${name}`], closure: 'dependencies' as const});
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
              graph: graph(name),
            })),
          }),
        );
        yield* (yield* CodeGraphIndexer).index({
          cwd: repo,
          threadnoteHome: home,
          project: {uri: 'threadnote://resources/repos/alpha', graph: graph('alpha')},
          sourceOnly: true,
          vectorPolicy: 'off',
        });
        yield* start('several');
        yield* start('one');
        yield* write('services/alpha/asset.ts', asset('__'));
        yield* write('services/beta/index.ts', 'export const beta = 2;\n');
        expect(yield* stop('several')).toBeUndefined();
        yield* write('services/beta/index.ts', 'export const beta = 1;\n');
        expect(yield* stop('one')).toContain('- "services/alpha/css.ts":2');
      }).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive),
    60_000,
  );
});
