import {Array as EffectArray, Effect, Order, Path, Record as EffectRecord} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect, it} from '@effect/vitest';
import {execFileSync} from '@threadnote/testing/node-child-process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from '@threadnote/testing/node-fs';
import {tmpdir} from '@threadnote/testing/node-os';
import {dirname, join} from '@threadnote/testing/node-path';
import {CodeGraphIndexer} from '@threadnote/graph/indexer';
import {codeGraphLayout} from '@threadnote/graph/layout';
import {CodeGraphStore, type StoredCodeGraph} from '@threadnote/graph/store';
import {native} from '@threadnote/graph/test/helpers/native-typescript-session';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {provideTestLayer} from '../helpers/effect-layer.js';

const LIB = 'packages/lib/src';
const TESTS = `${LIB}/__tests__`;

/** A package whose test folder has its own manifest that declares no dependency on the package. */
const NESTED_PACKAGE = {
  'package.json': '{"name":"@fixture/root","private":true,"workspaces":["packages/*"]}',
  'packages/lib/package.json':
    '{"name":"@fixture/lib","main":"src/build.ts","dependencies":{"@fixture/other":"workspace:*"}}',
  'packages/lib/tsconfig.json': '{"compilerOptions":{"baseUrl":".","paths":{"~/*":["src/*"]}}}',
  // These imports resolve only with the content of the manifests.
  [`${LIB}/uses.ts`]:
    'import {other} from "@fixture/other";\nimport {kept} from "~/build";\nexport function declared() { return other(); }\nexport function aliased() { return kept(); }\n',
  [`${LIB}/build.ts`]: 'export function build() { return 1; }\nexport function kept() { return 2; }\n',
  [`${LIB}/index.ts`]: 'export {build} from "./build";\n',
  [`${TESTS}/package.json`]: '{"name":"@fixture/unit"}',
  [`${TESTS}/build.spec.ts`]: 'import {build} from "../build";\nexport function direct() { return build(); }\n',
  [`${TESTS}/barrel.spec.ts`]: 'import {build} from "../index";\nexport function barrel() { return build(); }\n',
  [`${TESTS}/kept.spec.ts`]: 'import * as lib from "../build.js";\nexport function member() { return lib.kept(); }\n',
  [`${TESTS}/late.spec.ts`]: 'import {late} from "../late";\nexport function early() { return late(); }\n',
  [`${TESTS}/loud.spec.ts`]: 'import {late} from "../late.JS";\nexport function loud() { return late(); }\n',
  [`${TESTS}/spaced.spec.ts`]: 'import {late} from "..//late";\nexport function spaced() { return late(); }\n',
  [`${TESTS}/bare.spec.ts`]:
    'import {other} from "@fixture/other";\nimport {build} from "@fixture/lib";\nexport function bare() { return other() + build(); }\n',
  // The helper project passes a library function on, so its importer needs the helper's own boundary crossing.
  [`${TESTS}/helper/package.json`]: '{"name":"@fixture/helper"}',
  [`${TESTS}/helper/index.ts`]: 'export {build as helped} from "../../build";\n',
  [`${TESTS}/helper.spec.ts`]: 'import {helped} from "./helper";\nexport function helper() { return helped(); }\n',
  'packages/other/package.json': '{"name":"@fixture/other","main":"index.ts"}',
  'packages/other/index.ts': 'export function other() { return 3; }\n',
};

/** Only `app` has a manifest; the shared and script files belong to no project. */
const UNOWNED_FILES = {
  'app/package.json': '{"name":"@fixture/app"}',
  'app/main.ts': 'import {shared} from "../shared/util";\nexport function main() { return shared(); }\n',
  'shared/util.ts': 'export function shared() { return 1; }\n',
  'scripts/run.ts': 'import {main} from "../app/main";\nexport function run() { return main(); }\n',
};

/** A test in another project uses barrels that reexport by a path alias, by their own package name and by other packages. */
const BARRELS = {
  ...NESTED_PACKAGE,
  'packages/third/package.json': '{"name":"@fixture/third","main":"index.ts"}',
  'packages/third/index.ts': 'export function third() { return 4; }\n',
  [`${LIB}/alias.ts`]: 'export {build as viaAlias} from "~/build";\n',
  [`${LIB}/self.ts`]: 'export {build as viaSelf} from "@fixture/lib";\n',
  [`${LIB}/dependency.ts`]: 'export {other as viaDependency} from "@fixture/other";\n',
  [`${LIB}/undeclared.ts`]: 'export {third as viaUndeclared} from "@fixture/third";\n',
  [`${TESTS}/alias.spec.ts`]: 'import {viaAlias} from "../alias";\nexport function alias() { return viaAlias(); }\n',
  [`${TESTS}/self.spec.ts`]: 'import {viaSelf} from "../self";\nexport function self() { return viaSelf(); }\n',
  [`${TESTS}/dependency.spec.ts`]:
    'import {viaDependency} from "../dependency";\nexport function dependency() { return viaDependency(); }\n',
  [`${TESTS}/undeclared.spec.ts`]:
    'import {viaUndeclared} from "../undeclared";\nexport function undeclared() { return viaUndeclared(); }\n',
};

const RENAMED = 'export function compile() { return 1; }\nexport function kept() { return 2; }\n';

const calls = (graph: StoredCodeGraph) => {
  const names = new Map(EffectArray.map(graph.symbols, symbol => [symbol.id, `${symbol.path}#${symbol.name}`]));
  return EffectArray.sort(
    EffectArray.map(
      EffectArray.filter(graph.edges, edge => edge.relation === 'calls'),
      edge => `${edge.sourceName} -> ${edge.targetId === undefined ? 'unresolved' : names.get(edge.targetId)}`,
    ),
    Order.String,
  );
};

const comparable = (graph: StoredCodeGraph) => ({
  edges: EffectArray.sort(
    graph.edges,
    Order.mapInput(Order.String, (edge: {readonly id: string}) => edge.id),
  ),
  symbols: EffectArray.sort(
    graph.symbols,
    Order.mapInput(Order.String, (symbol: {readonly id: string}) => symbol.id),
  ),
});

const indexGraph = Effect.fnUntraced(function* (root: string, home: string, incrementalOverlay = true) {
  const indexer = yield* CodeGraphIndexer;
  const store = yield* CodeGraphStore;
  const path = yield* Path.Path;
  const threadnoteHome = join(root, home);
  const summary = yield* indexer.index({
    cwd: root,
    threadnoteHome,
    ...(incrementalOverlay ? {} : {incrementalOverlay: false}),
  });
  const layout = codeGraphLayout(path, threadnoteHome, summary.identity.checkoutId, summary.identity.worktreeId);
  return {graph: yield* store.loadGraph(layout.databasePath, summary.snapshot.id), summary};
});

const inRepository = <A, E, R>(
  files: Readonly<Record<string, string>>,
  use: (root: string) => Effect.Effect<A, E, R>,
) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const root = mkdtempSync(join(tmpdir(), 'threadnote-nested-package-'));
      writeFiles(root, {'.gitignore': '/.threadnote-*/\n', ...files});
      git(root, ['init', '-q']);
      git(root, ['config', 'user.name', 'Threadnote Test']);
      git(root, ['config', 'user.email', 'test@threadnote.local']);
      commit(root);
      return root;
    }),
    use,
    root => Effect.sync(() => rmSync(root, {force: true, recursive: true})),
  ).pipe(provideTestLayer(ApplicationLayer), TestClock.withLive);

describe('relative imports across a nested package.json', () => {
  native(it.effect)('resolve in a full index, while undeclared bare imports do not', () =>
    inRepository(NESTED_PACKAGE, root =>
      Effect.gen(function* () {
        const {graph} = yield* indexGraph(root, '.threadnote-full');
        expect(calls(graph)).toEqual([
          `aliased -> ${LIB}/build.ts#kept`,
          'bare -> unresolved',
          'bare -> unresolved',
          `barrel -> ${LIB}/build.ts#build`,
          'declared -> packages/other/index.ts#other',
          `direct -> ${LIB}/build.ts#build`,
          'early -> unresolved',
          `helper -> ${LIB}/build.ts#build`,
          'loud -> unresolved',
          `member -> ${LIB}/build.ts#kept`,
          'spaced -> unresolved',
        ]);
      }),
    ),
  );

  native(it.effect)('resolve between a project and files that no project owns', () =>
    inRepository(UNOWNED_FILES, root =>
      Effect.gen(function* () {
        const {graph} = yield* indexGraph(root, '.threadnote-full');
        expect(calls(graph)).toEqual(['main -> shared/util.ts#shared', 'run -> app/main.ts#main']);
        writeFiles(root, {'app/main.ts': 'export function start() { return 1; }\n'});
        const incremental = yield* indexGraph(root, '.threadnote-full');
        const full = yield* indexGraph(root, '.threadnote-fresh', false);
        expect(calls(incremental.graph)).toEqual(['run -> unresolved']);
        expect(comparable(incremental.graph)).toEqual(comparable(full.graph));
      }),
    ),
  );

  native(it.effect)('follow a barrel that reexports by any specifier its own project can use', () =>
    inRepository(BARRELS, root =>
      Effect.gen(function* () {
        const routes = (graph: StoredCodeGraph) =>
          EffectArray.filter(calls(graph), call => /^(?:alias|self|dependency|undeclared) /u.test(call));
        const resolved = [
          `alias -> ${LIB}/build.ts#build`,
          'dependency -> packages/other/index.ts#other',
          `self -> ${LIB}/build.ts#build`,
          'undeclared -> unresolved',
        ];
        expect(routes((yield* indexGraph(root, '.threadnote-incremental')).graph)).toEqual(resolved);
        const importers = EffectArray.filter(EffectRecord.toEntries(BARRELS), ([path]) =>
          /\/(?:alias|self|dependency|undeclared)\.spec\.ts$/u.test(path),
        );
        writeFiles(
          root,
          EffectRecord.fromEntries(EffectArray.map(importers, ([path, text]) => [path, `// edited\n${text}`])),
        );
        const incremental = yield* indexGraph(root, '.threadnote-incremental');
        const full = yield* indexGraph(root, '.threadnote-fresh', false);
        expect(incremental.summary.materialization?.mode).toMatch(/^incremental-/u);
        expect(routes(incremental.graph)).toEqual(resolved);
        expect(comparable(incremental.graph)).toEqual(comparable(full.graph));
      }),
    ),
  );

  const CHANGES = [
    {
      label: 'an edited function body',
      files: {[`${LIB}/build.ts`]: 'export function build() { return 9; }\nexport function kept() { return 2; }\n'},
      expected: [
        `aliased -> ${LIB}/build.ts#kept`,
        'declared -> packages/other/index.ts#other',
        `direct -> ${LIB}/build.ts#build`,
      ],
    },
    {
      label: 'a renamed export',
      everyMode: true,
      files: {[`${LIB}/build.ts`]: RENAMED},
      expected: ['barrel -> unresolved', 'direct -> unresolved', 'helper -> unresolved'],
    },
    {
      label: 'an added target file',
      everyMode: true,
      files: {[`${LIB}/late.ts`]: 'export function late() { return 4; }\n'},
      expected: EffectArray.map(['early', 'loud', 'spaced'], name => `${name} -> ${LIB}/late.ts#late`),
    },
    {
      label: 'an added file that takes precedence over the old target',
      files: {[`${LIB}/build.js`]: 'export function kept() { return 3; }\n'},
      expected: [`direct -> ${LIB}/build.ts#build`, `member -> ${LIB}/build.js#kept`],
    },
    {
      label: 'an edited importer',
      files: {
        [`${TESTS}/helper.spec.ts`]:
          'import {helped} from "./helper";\nexport function helper() { return helped() + 1; }\n',
      },
      expected: [`helper -> ${LIB}/build.ts#build`],
    },
    {
      label: 'a deleted target file',
      files: {[`${LIB}/build.ts`]: undefined},
      expected: ['direct -> unresolved', 'member -> unresolved'],
    },
  ] as const;

  for (const change of CHANGES) {
    const modes = ['dirty', 'committed', 'dirty before the first index'] as const;
    for (const mode of 'everyMode' in change ? modes : EffectArray.take(modes, 1)) {
      native(it.effect)(
        `follow ${change.label} in an incremental index (${mode})`,
        () =>
          inRepository(NESTED_PACKAGE, root =>
            Effect.gen(function* () {
              if (mode !== 'dirty before the first index') yield* indexGraph(root, '.threadnote-incremental');
              writeFiles(root, change.files);
              if (mode === 'committed') commit(root);
              const incremental = yield* indexGraph(root, '.threadnote-incremental');
              const full = yield* indexGraph(root, '.threadnote-full', false);
              expect(incremental.summary.materialization?.mode).toMatch(/^incremental-/u);
              expect(calls(incremental.graph)).toEqual(expect.arrayContaining([...change.expected]));
              expect(comparable(incremental.graph)).toEqual(comparable(full.graph));
            }),
          ),
        120_000,
      );
    }
  }
});

function writeFiles(root: string, files: Readonly<Record<string, string | undefined>>): void {
  for (const [path, content] of EffectRecord.toEntries(files)) {
    const target = join(root, path);
    if (content === undefined) rmSync(target);
    else {
      mkdirSync(dirname(target), {recursive: true});
      writeFileSync(target, content);
    }
  }
}

function commit(root: string): void {
  git(root, ['add', '-A']);
  git(root, ['commit', '-qm', 'fixture']);
}

function git(root: string, arguments_: readonly string[]): void {
  execFileSync('git', arguments_, {cwd: root, stdio: 'ignore'});
}
