import {Effect, FileSystem, Layer, Path, pipe, Record} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect, it} from '@effect/vitest';
import {CommandExecutor, runCommandEffect} from '@threadnote/platform/command';
import {makeIdempotentFixtureTempDirectoryScoped} from '@threadnote/testing/fixture-temp-directory';
import {observeCodeGraphAdmissionEnvironment} from '@threadnote/graph/admission_freshness';
import {extractorSetIdentity} from '@threadnote/graph/indexer';
import {
  codeGraphInventoryScopeEvidence,
  inventoryRepository,
  observeCodeGraphStatusScope,
} from '@threadnote/graph/inventory';
import {BUILTIN_LANGUAGE_PACK_REGISTRY} from '@threadnote/graph/languages/registry';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {inventoryIndexScope} from '../../src/inventory/scope.js';
import {CODE_GRAPH_SCOPE_BASIS_FILES_MAXIMUM} from '../../src/inventory/scope_basis_cache.js';
import {citationPlatformLayer} from '../helpers/citation-platform.js';

let treeScans = 0;
let beforeGit: ((args: readonly string[]) => Effect.Effect<void>) | undefined;
const platformLayer = Layer.effect(
  CommandExecutor,
  Effect.gen(function* () {
    const executor = yield* CommandExecutor;
    return CommandExecutor.of({
      ...executor,
      execute: (command, args, options) => {
        if (command === 'git' && args.includes('ls-tree')) treeScans += 1;
        const run = executor.execute(command, args, options);
        return command === 'git' && beforeGit !== undefined ? beforeGit(args).pipe(Effect.andThen(run)) : run;
      },
    });
  }),
).pipe(Layer.provideMerge(citationPlatformLayer));

const project = {
  uri: 'threadnote://resources/repos/a',
  graph: {closure: 'dependencies' as const, roots: ['apps/a']},
};

/** Memory caches belong to one registry object, so a new object sees only what an earlier process left on disk. */
const newProcess = () => ({...BUILTIN_LANGUAGE_PACK_REGISTRY});

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const temp = yield* makeIdempotentFixtureTempDirectoryScoped(fs, 'threadnote-scope-basis-');
  const root = path.join(temp, 'repo');
  const home = path.join(temp, 'home');
  yield* fs.makeDirectory(home, {recursive: true});
  const write = (relative: string, content: string) =>
    fs
      .makeDirectory(path.dirname(path.join(root, relative)), {recursive: true})
      .pipe(Effect.andThen(fs.writeFileString(path.join(root, relative), content)));
  const git = (...args: readonly string[]) => runCommandEffect('git', ['-C', root, ...args]);
  const commit = git('add', '.').pipe(
    Effect.andThen(git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'change')),
  );
  const manifest = (name: string, dependencies: Readonly<{[name: string]: string}> = {}) =>
    JSON.stringify({name, dependencies});
  yield* write('package.json', JSON.stringify({private: true, workspaces: ['apps/*', 'shared/*']}));
  yield* write('.gitignore', 'ignored/\n');
  yield* write('apps/a/package.json', manifest('@fixture/a', {'@fixture/core': 'workspace:*'}));
  yield* write('apps/a/index.ts', 'export const a = 1;\n');
  yield* write('apps/a/secondary.ts', 'export const secondary = 1;\n');
  yield* write('apps/a/logo.svg', '<svg xmlns="http://www.w3.org/2000/svg"/>\n');
  yield* write('apps/b/package.json', manifest('@fixture/b'));
  yield* write('apps/b/index.ts', 'export const b = 1;\n');
  yield* write('shared/core/package.json', manifest('@fixture/core'));
  yield* write('shared/core/index.ts', 'export const core = 1;\n');
  yield* git('init', '-q');
  yield* commit;

  const observe = Effect.gen(function* () {
    const identity = yield* resolveRepositoryIdentity(root);
    treeScans = 0;
    const observed = yield* observeCodeGraphStatusScope(identity, project, {
      includeOpaqueCorpusAssets: false,
      languagePacks: newProcess(),
      threadnoteHome: home,
    });
    return {observed, scanned: treeScans > 0};
  });
  /** A complete scan that uses no status cache. */
  const scan = Effect.gen(function* () {
    const identity = yield* resolveRepositoryIdentity(root);
    const languagePacks = newProcess();
    const inventory = yield* inventoryRepository(identity, {
      project,
      languagePacks,
      includeOpaqueCorpusAssets: false,
      scopeObservationOnly: true,
    });
    return {
      scope: inventory.scope,
      evidence: codeGraphInventoryScopeEvidence(
        inventory,
        identity,
        extractorSetIdentity(inventory.files, languagePacks),
        yield* observeCodeGraphAdmissionEnvironment(identity),
      ),
    };
  });
  const expectObservation = (label: string, scanned: boolean) =>
    Effect.gen(function* () {
      const result = yield* observe;
      expect(result.observed, label).toEqual(yield* scan);
      expect(result.scanned, label).toBe(scanned);
    });
  const index = Effect.gen(function* () {
    const identity = yield* resolveRepositoryIdentity(root);
    return yield* inventoryIndexScope(identity, project, {
      includeOpaqueCorpusAssets: false,
      languagePacks: newProcess(),
      threadnoteHome: home,
    });
  });
  const {checkoutId} = yield* resolveRepositoryIdentity(root);
  const cacheDirectory = path.join(home, 'indexes', 'code-graph', 'repositories', checkoutId, 'scope-basis');
  const cacheFile = fs
    .readDirectory(cacheDirectory)
    .pipe(Effect.map(names => path.join(cacheDirectory, names[0] ?? 'missing')));
  return {
    cacheDirectory,
    cacheFile,
    commit,
    expectObservation,
    fs,
    git,
    home,
    index,
    manifest,
    observe,
    path,
    root,
    write,
  };
});

describe('stored scope basis', () => {
  it.layer(platformLayer)(it => {
    it.effect('gives a new process the result of a complete scan and drops a basis whose inputs changed', () =>
      Effect.gen(function* () {
        const {cacheDirectory, cacheFile, commit, expectObservation, fs, git, manifest, path, root, write} =
          yield* fixture;
        yield* expectObservation('empty cache', true);
        yield* expectObservation('clean tree', false);
        expect(Number((yield* fs.stat(yield* cacheFile)).mode) & 0o777).toBe(0o600);

        yield* write('apps/b/index.ts', 'export const b = 2;\n');
        yield* expectObservation('changed file outside the scope', false);
        yield* write('apps/a/index.ts', 'export const a = 2;\n');
        yield* write('apps/a/script.py', 'VALUE = 1\n');
        yield* fs.remove(path.join(root, 'apps/a/logo.svg'));
        yield* expectObservation('changed files in the scope', false);
        yield* git('checkout', '-q', '--', '.');
        yield* fs.remove(path.join(root, 'apps/a/script.py'));

        // This file hides itself from git status, so only the live ignore digest can reveal it.
        yield* write('apps/a/.gitignore', '.gitignore\nsecondary.ts\n');
        yield* expectObservation('new ignore file', true);
        yield* expectObservation('same ignore file', false);
        yield* fs.remove(path.join(root, 'apps/a/.gitignore'));
        yield* expectObservation('removed ignore file', true);
        yield* write('apps/a/.GITIGNORE', '.gitignore\n.GITIGNORE\nsecondary.ts\n');
        yield* expectObservation('new upper-case ignore file', true);
        yield* fs.remove(path.join(root, 'apps/a/.GITIGNORE'));
        // On a case-sensitive file system this is an ordinary untracked file, so the earlier basis is still stored.
        yield* expectObservation('removed upper-case ignore file', yield* fs.exists(path.join(root, '.GITIGNORE')));
        yield* write('.gitignore', 'ignored/\nsecondary.ts\n');
        yield* expectObservation('changed tracked ignore file', true);
        yield* git('checkout', '-q', '--', '.');

        yield* write('apps/a/package.json', manifest('@fixture/a', {'@fixture/b': 'workspace:*'}));
        yield* expectObservation('changed manifest', true);
        yield* commit;
        yield* expectObservation('new commit', true);
        yield* expectObservation('same new commit', false);
        expect(yield* fs.readDirectory(cacheDirectory)).toHaveLength(1);
      }),
    );

    it.effect('scans again for an unusable file, and still answers when the file cannot be written', () =>
      Effect.gen(function* () {
        const {cacheDirectory, cacheFile, expectObservation, fs} = yield* fixture;
        yield* expectObservation('empty cache', true);
        const file = yield* cacheFile;
        const stored = yield* fs.readFileString(file);
        const damaged = {
          changed: pipe(stored, EffectString.replace('apps/a/index.ts', 'apps/a/other.ts')),
          cut: pipe(stored, EffectString.slice(0, -20)),
          oversized: stored + EffectString.repeat(5 * 1_048_576)(' '),
        };
        for (const [label, content] of Record.toEntries(damaged)) {
          yield* fs.writeFileString(file, content);
          yield* expectObservation(label, true);
          expect(yield* fs.readFileString(file), label).toBe(stored);
        }
        yield* fs.remove(cacheDirectory, {recursive: true});
        yield* fs.writeFileString(cacheDirectory, 'not a directory');
        yield* expectObservation('no cache directory', true);
      }),
    );

    it.effect('keeps no basis of a scan that saw an ignore file that changed and then returned to its content', () =>
      Effect.gen(function* () {
        const {cacheDirectory, commit, expectObservation, fs, git, index, observe, path, root, write} = yield* fixture;
        const context = yield* Effect.context<Effect.Services<ReturnType<typeof git>>>();
        const checkout = (branch: string) =>
          git('checkout', '-q', branch).pipe(Effect.provideContext(context), Effect.orDie);
        yield* git('checkout', '-q', '-b', 'other');
        yield* write('apps/a/.gitignore', 'secondary.ts\n');
        yield* commit;
        yield* git('checkout', '-q', '-');
        const rewrite = Effect.fnUntraced(function* (relative: string) {
          const file = path.join(root, relative);
          const content = yield* fs.readFileString(file);
          return [
            relative,
            Effect.orDie(fs.writeFileString(file, 'secondary.ts\n')),
            Effect.orDie(fs.writeFileString(file, content)),
          ] as const;
        });
        for (const [input, change, restore] of [
          yield* rewrite('.gitignore'),
          yield* rewrite('.git/info/exclude'),
          ['a branch', Effect.asVoid(checkout('other')), Effect.asVoid(checkout('-'))] as const,
        ]) {
          for (const [label, run] of [
            ['status', Effect.asVoid(observe)],
            ['index', Effect.asVoid(index)],
          ] as const) {
            let state: 'before' | 'changed' | 'restored' = 'before';
            // The change comes with the tree scan, and the first ignore command after the scan finds the old content.
            beforeGit = args =>
              Effect.suspend(() => {
                if (state === 'before' && args.includes('ls-tree')) {
                  state = 'changed';
                  return change;
                }
                if (state === 'changed' && (args.includes('ls-files') || args.includes('rev-parse'))) {
                  state = 'restored';
                  return restore;
                }
                return Effect.void;
              });
            yield* run.pipe(
              Effect.ensuring(
                Effect.sync(() => {
                  beforeGit = undefined;
                }),
              ),
            );
            expect(state).toBe('restored');
            yield* expectObservation(`${label} with ${input}`, true);
            yield* fs.remove(cacheDirectory, {recursive: true});
          }
        }
      }),
    );

    it.effect('does not write to or clean a directory behind a symbolic link', () =>
      Effect.gen(function* () {
        const {cacheDirectory, expectObservation, fs, home, path} = yield* fixture;
        const other = path.join(home, 'other');
        const decoy = (count: number) => `${EffectString.padStart(64, '0')(String(count))}.json`;
        yield* fs.makeDirectory(path.dirname(cacheDirectory), {recursive: true});
        yield* fs.makeDirectory(other);
        yield* fs.symlink(other, cacheDirectory);
        for (let count = 0; count <= CODE_GRAPH_SCOPE_BASIS_FILES_MAXIMUM; count += 1)
          yield* fs.writeFileString(path.join(other, decoy(count)), '');
        yield* expectObservation('symbolic link', true);
        expect(yield* fs.readDirectory(other)).toHaveLength(CODE_GRAPH_SCOPE_BASIS_FILES_MAXIMUM + 1);
      }),
    );

    it.effect('is filled by an index run, except when a changed manifest can change the scope', () =>
      Effect.gen(function* () {
        const {cacheDirectory, expectObservation, fs, git, index, manifest, path, write} = yield* fixture;
        yield* write('apps/a/package.json', manifest('@fixture/a', {'@fixture/b': 'workspace:*'}));
        yield* index;
        expect(yield* fs.exists(cacheDirectory)).toBe(false);
        yield* git('checkout', '-q', '--', '.');

        yield* fs.makeDirectory(cacheDirectory, {recursive: true});
        for (let count = 0; count <= CODE_GRAPH_SCOPE_BASIS_FILES_MAXIMUM; count += 1) {
          const old = path.join(cacheDirectory, `${EffectString.padStart(64, '0')(String(count))}.json`);
          yield* fs.writeFileString(old, '');
          yield* fs.utimes(old, 1, 1);
        }
        yield* fs.writeFileString(path.join(cacheDirectory, 'notes.txt'), 'not a basis');
        yield* write('apps/a/index.ts', 'export const a = 2;\n');
        yield* index;
        const names = yield* fs.readDirectory(cacheDirectory);
        expect(names).toContain('notes.txt');
        expect(names).toHaveLength(CODE_GRAPH_SCOPE_BASIS_FILES_MAXIMUM + 1);
        yield* expectObservation('changed file in the scope', false);
        yield* git('checkout', '-q', '--', '.');
        yield* expectObservation('clean tree', false);
      }),
    );
  });
});
