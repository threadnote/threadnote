import * as EffectArray from 'effect/Array';
import * as EffectString from 'effect/String';
import * as EffectRecord from 'effect/Record';
import * as EffectOption from 'effect/Option';
import {describe, expect} from 'vitest';
import {it as effectIt} from '@effect/vitest';
import {Context, Effect, FileSystem, Layer, Order, Path} from 'effect';
import {TestClock} from 'effect/testing';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import {CodeGraphIndexer} from '@threadnote/graph/indexer';
import {CodeGraphStore, type CodeGraphStoreShape} from '@threadnote/graph/store';
import {CodeGraphLanguagePackRegistry} from '@threadnote/graph/languages/registry';
import {CodeGraphMaintenanceCoordinator} from '@threadnote/graph/maintenance/coordinator';
import {CodeGraphParserPool} from '@threadnote/graph/parser_worker';
import {TreeSitterRuntime} from '@threadnote/graph/tree_sitter/runtime';
import {CodeGraphEmbeddingIndex} from '@threadnote/graph/embedding';
import {CodeGraphObservability, CodeGraphProcessActivity} from '@threadnote/graph/runtime_ports';
import {codeGraphLayout} from '@threadnote/graph/layout';
import {
  CODE_GRAPH_CONTRACT_MAXIMUM_TOKENS,
  readCodeGraphContractEvidence,
  type CodeGraphContractEvidence,
  renderCodeGraphContractEvidence,
} from '@threadnote/graph/query/contract_evidence';
import {AGENT_RESPONSE_ESTIMATED_BYTES_PER_TOKEN} from '@threadnote/protocol/agent-response';
import {SystemInfo} from '@threadnote/platform/system';
import {runCommandEffect} from '@threadnote/platform/command';
import {citationPlatformLayer} from '../helpers/citation-platform.js';

const platform = Layer.effect(
  SystemInfo,
  Effect.gen(function* () {
    const system = yield* SystemInfo;
    const path = yield* Path.Path;
    return SystemInfo.of({
      ...system,
      developmentEntrypoint: yield* path.fromFileUrl(
        new URL('../../../../apps/threadnote/src/standalone.ts', import.meta.url),
      ),
      environment: () => ({...system.environment(), THREADNOTE_CODE_GRAPH_PARSER_WORKERS: '1'}),
    });
  }),
).pipe(Layer.provideMerge(citationPlatformLayer));
const ports = Layer.mergeAll(
  Layer.succeed(CodeGraphProcessActivity, {withActivity: (_role, _operation, program) => program}),
  Layer.succeed(CodeGraphObservability, {
    makeBuildReporter: () =>
      Effect.succeed({
        observeExtractedFactBytes: () => Effect.void,
        observeInventory: () => Effect.void,
        observeOverlay: () => Effect.void,
        progress: () => Effect.void,
        terminal: () => Effect.void,
      }),
    makeWorksetReporter: Effect.succeed({
      failure: () => Effect.void,
      progress: () => Effect.void,
      terminal: () => Effect.void,
    }),
    backgroundFailure: () => Effect.void,
  }),
  Layer.succeed(CodeGraphEmbeddingIndex, {
    check: () => Effect.succeed({state: 'unavailable' as const, reason: 'vectors disabled'}),
    ensure: () => Effect.die('No inference'),
    search: () => Effect.die('No query inference'),
  }),
  FetchHttpClient.layer,
);
const base = Layer.mergeAll(platform, ports);
const storeLayer = CodeGraphStore.layer.pipe(Layer.provideMerge(base));
const dependencies = Layer.mergeAll(
  CodeGraphMaintenanceCoordinator.layer.pipe(Layer.provideMerge(storeLayer)),
  CodeGraphParserPool.layer.pipe(Layer.provideMerge(base)),
  TreeSitterRuntime.layer.pipe(Layer.provideMerge(base)),
  CodeGraphLanguagePackRegistry.layer,
);

type Files = Readonly<Record<string, string>>;
type ContractOptions = Omit<
  Parameters<typeof readCodeGraphContractEvidence>[0],
  'databasePath' | 'identity' | 'layout' | 'selector' | 'snapshot' | 'store' | 'threadnoteHome'
> & {
  readonly path?: string;
  readonly query?: string;
  readonly symbol?: string;
  readonly wrapStore?: (store: CodeGraphStoreShape) => CodeGraphStoreShape;
};

/** Index a committed fixture repository with vectors off, then run `use` with a contract reader over it. */
const withIndexedFixture = <A, E>(
  files: Files,
  use: (fixture: {
    readonly contract: (options: ContractOptions) => Effect.Effect<CodeGraphContractEvidence, unknown>;
    readonly lookupUnresolved: (
      names: readonly string[],
    ) => Effect.Effect<'absent' | 'found' | 'index-pending', unknown>;
    readonly write: (path: string, content: string) => Effect.Effect<void, unknown>;
  }) => Effect.Effect<A, E>,
) =>
  TestClock.withLive(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({prefix: 'contract-evidence-'});
      return yield* Effect.scoped(
        Effect.gen(function* () {
          const services = yield* Layer.build(dependencies);
          return yield* Effect.gen(function* () {
            const cwd = path.join(root, 'repo');
            const home = path.join(root, 'home');
            yield* fs.makeDirectory(cwd);
            yield* fs.makeDirectory(home);
            const git = (args: readonly string[]) => runCommandEffect('git', ['-C', cwd, ...args]);
            yield* git(['init', '--quiet']);
            for (const [file, content] of EffectRecord.toEntries(files)) {
              yield* fs.makeDirectory(path.dirname(path.join(cwd, file)), {recursive: true});
              yield* fs.writeFileString(path.join(cwd, file), content);
            }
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
              'contract fixture',
            ]);
            const store = yield* CodeGraphStore;
            const indexer = Context.get(yield* Layer.build(CodeGraphIndexer.layer), CodeGraphIndexer);
            const summary = yield* indexer.index({cwd, threadnoteHome: home, sourceOnly: true, vectorPolicy: 'off'});
            const layout = codeGraphLayout(path, home, summary.identity.checkoutId, summary.identity.worktreeId);
            return yield* use({
              contract: ({path: file, query, symbol, wrapStore, ...options}) =>
                readCodeGraphContractEvidence({
                  ...options,
                  selector:
                    file !== undefined
                      ? {kind: 'file', value: file}
                      : query !== undefined
                        ? {kind: 'query', value: query}
                        : {kind: 'symbol', value: symbol ?? ''},
                  databasePath: layout.databasePath,
                  identity: summary.identity,
                  layout,
                  snapshot: summary.snapshot,
                  store: wrapStore === undefined ? store : wrapStore(store),
                  threadnoteHome: home,
                }).pipe(Effect.provideContext(services)),
              lookupUnresolved: names =>
                store.lookupUnresolvedEdgeToNames(layout.databasePath, summary.snapshot.id, names, [
                  'calls',
                  'constructs',
                ]),
              write: (file, content) => fs.writeFileString(path.join(cwd, file), content),
            });
          }).pipe(Effect.provideContext(services));
        }),
      );
    }),
  );

const SESSION_PY = 'def restore_session(token, credentials=None):\n    return token\n';
const CALLERS_PY = EffectArray.join(
  [
    'from session import restore_session',
    '',
    'def a():',
    '    return restore_session("t1", credentials=load_credentials())',
    '',
    'def b():',
    '    return restore_session("t2")',
    '',
    'def c(creds):',
    '    return restore_session(',
    '        "t3",',
    '        credentials=creds,',
    '    )',
    '',
    'def d():',
    '    return restore_session("t4", credentials={"user": "x"})',
    '',
    'def e():',
    '    return restore_session("t5")',
    '',
    'def f(creds):',
    '    return [restore_session("t6", credentials=creds)]',
    '',
    'def load_credentials():',
    '    return {}',
    '',
  ],
  '\n',
);

const SESSION_TS =
  'export function restoreSession(token: string, credentials?: object): string {\n  return token;\n}\n';
const CALLERS_TS = EffectArray.join(
  [
    "import {restoreSession} from './session';",
    '',
    'export function a(): string {',
    "  return restoreSession('t1', {user: 'a'});",
    '}',
    'export function b(): string {',
    "  return restoreSession('t2');",
    '}',
    'export function c(creds: object): string {',
    '  return restoreSession(',
    "    't3',",
    '    creds,',
    '  );',
    '}',
    'export function d(): string {',
    "  return restoreSession('t4', loadCredentials());",
    '}',
    'export function e(): string {',
    "  return restoreSession('t5');",
    '}',
    'export function f(creds: object): string[] {',
    "  return [restoreSession('t6', creds)];",
    '}',
    'function loadCredentials(): object {',
    '  return {};',
    '}',
    '',
  ],
  '\n',
);

interface Scenario {
  readonly files: Files;
  readonly language: string;
  readonly symbol: string;
}
const argumentScenarios = (items: readonly (Scenario & {readonly argument: RegExp; readonly multiLine: string})[]) =>
  items;
const languageScenarios = (items: readonly (Scenario & {readonly text: string})[]) => items;

effectIt.layer(citationPlatformLayer)(it => {
  describe('contract evidence', () => {
    it.effect(
      'lists value uses apart from calls, with aliases, and skips shadowed names, types and unrelated files',
      () =>
        withIndexedFixture(
          {
            'src/marker.ts':
              'export const marker = /a/g;\nexport function reset() {\n  marker.lastIndex = 0;\n}\nexport class Box {}\n',
            'src/alias.ts':
              "import {marker as found} from './marker';\nexport const strip = (text: string) =>\n  text.replace(\n    found,\n    '',\n  );\n",
            'src/shadow.ts':
              "import {marker} from './marker';\nexport const call = (marker: string) => marker.length;\nexport const inner = () => {\n  const marker = 'x';\n  return [marker];\n};\nexport type Marker = typeof marker;\n",
            'src/box.tsx': "import {Box} from './marker';\nexport const make = (box: Box): Box => box;\n",
            'src/lib.ts':
              'export const limitValue = 1;\nexport const alpha = 1;\nexport const handler = 1;\nexport class Base {}\nexport interface Shape {}\n',
            'src/other.ts': 'export const limitValue = 2;\n',
            'src/two_limits.ts':
              "import {limitValue} from './lib';\nimport {limitValue as otherLimit} from './other';\nsend(limitValue);\nsend(otherLimit);\n",
            'src/namespace.ts':
              "import * as lib from './lib';\nconst alpha = 2;\nexport const both = () => [lib.alpha(1), alpha];\n",
            'src/hidden.ts':
              "import {handler} from './lib';\nexport const own = function handler(): unknown {\n  return handler;\n};\nexport function hoisted(): unknown {\n  if (own) {\n    var handler = 1;\n  }\n  return handler;\n}\nexport type Handler = typeof handler;\n",
            'src/derived.ts':
              "import {Base, type Shape} from './lib';\nexport class Derived extends Base implements Shape {}\nexport interface Wide extends Shape {}\n",
            'limits.py': 'def pick(name):\n    return name\n\n\ndef spell(pick):\n    return list(pick)\n',
            'use_limits.py':
              'from limits import pick\n\n\ndef names(items):\n    return sorted(items, key=pick)\n\n\ndef opened(path, value: pick):\n    with open(path) as pick:\n        return [pick]\n',
            'go.mod': 'module example.com/m\n\ngo 1.22\n',
            'gp/gp.go':
              'package gp\n\nfunc Choose(a string) string { return a }\n\nfunc Run() string {\n\treturn Apply(Choose)\n}\n\ntype Options struct{ Choose string }\n\nvar defaults = Options{Choose: "a"}\n\nfunc Shadow(Choose string) []string {\n\treturn []string{Choose}\n}\n',
            'Cargo.toml': '[package]\nname = "r"\nversion = "0.1.0"\nedition = "2021"\n',
            'src/lib.rs':
              'pub fn keep(a: u32) -> u32 { a }\npub fn run() -> Vec<u32> {\n    vec![1].into_iter().map(keep).collect()\n}\npub fn shadow(keep: u32) -> Vec<u32> {\n    Vec::from([keep])\n}\npub fn patterns(items: Vec<Option<u32>>) -> Vec<u32> {\n    for keep in items.iter() { show(&[keep]); }\n    if let Some(keep) = items[0] { show(&[keep]); }\n    match items[1] { Some(keep) => vec![keep], None => vec![] }\n}\n',
          },
          ({contract}) =>
            Effect.gen(function* () {
              const marker = yield* contract({symbol: 'marker'});
              expect(marker.callers.total).toBe(0);
              expect(marker.uses.sites).toEqual([
                {path: 'src/alias.ts', line: 4, name: 'marker', text: 'text.replace(\n    found,'},
                {path: 'src/marker.ts', line: 3, name: 'marker', text: 'marker.lastIndex = 0;'},
              ]);
              expect(marker.unresolvedReasons).toContain('value-reference');

              const box = yield* contract({symbol: 'Box'});
              expect(box.uses.total).toBe(0);
              expect(box.importers).toEqual({total: 1, paths: ['src/box.tsx']});
              expect(renderCodeGraphContractEvidence(box)).toContain('does not prove that nothing uses the target');

              const placesOf = (symbol: string) =>
                Effect.map(contract({symbol}), evidence =>
                  EffectArray.map(evidence.uses.sites, use => `${use.path}:${use.line}`),
                );
              // A name belongs to the target only where its own import binds it.
              expect(yield* placesOf('src/lib.ts#limitValue')).toEqual(['src/two_limits.ts:3']);
              expect(yield* placesOf('src/lib.ts#alpha')).toEqual([]);
              expect(yield* placesOf('src/lib.ts#handler')).toEqual([]);
              expect(yield* placesOf('Base')).toEqual(['src/derived.ts:2']);
              expect(yield* placesOf('Shape')).toEqual([]);
              expect(yield* placesOf('pick')).toEqual(['use_limits.py:5']);
              expect(yield* placesOf('Choose')).toEqual(['gp/gp.go:6']);
              expect(yield* placesOf('keep')).toEqual(['src/lib.rs:3']);
            }),
        ),
      120_000,
    );

    for (const fixture of argumentScenarios([
      {
        language: 'Python',
        files: {'session.py': SESSION_PY, 'callers.py': CALLERS_PY},
        symbol: 'restore_session',
        multiLine: 'restore_session(\n        "t3",\n        credentials=creds,\n    )',
        argument: /credentials=/u,
      },
      {
        language: 'TypeScript',
        files: {'src/session.ts': SESSION_TS, 'src/callers.ts': CALLERS_TS},
        symbol: 'restoreSession',
        multiLine: "restoreSession(\n    't3',\n    creds,\n  )",
        argument: /'t\d',\s*\S/u,
      },
    ]))
      it.effect(
        `lists every ${fixture.language} call site with lines and the exact call text including arguments`,
        () =>
          withIndexedFixture(fixture.files, ({contract}) =>
            Effect.gen(function* () {
              const evidence = yield* contract({symbol: fixture.symbol});
              expect(evidence.callers.total).toBe(6);
              expect(evidence.callers.omitted).toBe(0);
              expect(evidence.callers.sites).toHaveLength(6);
              for (const site of evidence.callers.sites) {
                expect(site.path).toMatch(/callers\.(?:py|ts)$/u);
                expect(site.startLine).toBeGreaterThan(0);
                expect(site.endLine).toBeGreaterThanOrEqual(site.startLine);
                expect(site.stale).toBeUndefined();
                expect(EffectString.startsWith(fixture.symbol)(site.text ?? '')).toBe(true);
              }
              const withArguments = EffectArray.filter(evidence.callers.sites, site =>
                fixture.argument.test(site.text ?? ''),
              );
              expect(withArguments).toHaveLength(4);
              const multiLine = EffectOption.getOrUndefined(
                EffectArray.findFirst(evidence.callers.sites, site => site.endLine > site.startLine),
              );
              expect(multiLine?.text).toBe(fixture.multiLine);
              expect(multiLine?.endLine).toBe((multiLine?.startLine ?? 0) + 3);
              expect(evidence.symbolVectors).toBe('absent');
              expect(evidence.mayHaveUnresolvedCalls).toBe(false);
              const rendered = renderCodeGraphContractEvidence(evidence);
              expect(rendered).toContain('Callers: 6 resolved call sites');
              expect(rendered).toContain('symbolVectors: absent');
            }),
          ),
        60_000,
      );

    for (const fixture of languageScenarios([
      {
        language: 'JavaScript',
        files: {
          'lib.js': 'export function restoreSession(token, credentials) { return token; }\n',
          'app.js':
            "import {restoreSession} from './lib.js';\nexport function a() {\n  return restoreSession('t', {user: 1});\n}\n",
        },
        symbol: 'restoreSession',
        text: "restoreSession('t', {user: 1})",
      },
      {
        language: 'Go',
        files: {
          'session.go':
            'package session\n\nfunc RestoreSession(token string, credentials map[string]string) string {\n\treturn token\n}\n\nfunc caller() string {\n\treturn RestoreSession("t", map[string]string{"user": "x"})\n}\n',
        },
        symbol: 'RestoreSession',
        text: 'RestoreSession("t", map[string]string{"user": "x"})',
      },
      {
        language: 'Rust',
        files: {
          'src/lib.rs':
            'pub fn restore_session(token: &str, credentials: Option<&str>) -> String {\n    token.to_string()\n}\n\npub fn caller() -> String {\n    restore_session("t", Some("creds"))\n}\n',
        },
        symbol: 'restore_session',
        text: 'restore_session("t", Some("creds"))',
      },
    ]))
      it.effect(
        `indexes a ${fixture.language} fixture and returns the whole call expression`,
        () =>
          withIndexedFixture(fixture.files, ({contract}) =>
            Effect.gen(function* () {
              const evidence = yield* contract({symbol: fixture.symbol});
              expect(EffectArray.map(evidence.callers.sites, site => site.text)).toEqual([fixture.text]);
              expect(evidence.callers.total).toBe(1);
              expect(renderCodeGraphContractEvidence(evidence)).toContain('Callers: 1 resolved call site;');
            }),
          ),
        60_000,
      );

    it.effect(
      'names the declarations of the file when path#symbol matches none of them, without choosing one',
      () => {
        const others = EffectArray.join(
          EffectArray.makeBy(14, index => `export const other${index} = ${index};`),
          '\n',
        );
        return withIndexedFixture(
          {
            'src/invoice.ts': `${others}\nexport class InvoiceRecord {}\n`,
            'src/use.ts': "import {InvoiceRecord} from './invoice';\nexport const one = () => new InvoiceRecord();\n",
          },
          ({contract}) =>
            Effect.gen(function* () {
              const evidence = yield* contract({symbol: 'src/invoice.ts#Invoice'});
              expect(evidence.targets).toEqual([]);
              expect(evidence.declarations).toMatchObject({path: 'src/invoice.ts', total: 15, omitted: 5});
              expect(evidence.declarations?.entries).toHaveLength(10);
              expect(evidence.declarations?.entries[0]).toEqual({
                kind: 'class',
                line: 15,
                qualifiedName: 'InvoiceRecord',
              });
              const text = renderCodeGraphContractEvidence(evidence);
              expect(text).toContain('- class InvoiceRecord (line 15)');
              expect(text).not.toContain('Callers: 0');

              const missing = yield* contract({symbol: 'src/missing.ts#Invoice'});
              expect(missing.declarations).toBeUndefined();
              expect(missing.warnings[0]).toContain('no declarations in "src/missing.ts"');
            }),
        );
      },
      60_000,
    );

    it.effect(
      'bounds 300 call sites and 40 referencing tests and keeps totals, omitted counts and the output budget',
      () => {
        const files: Record<string, string> = {'session.py': SESSION_PY};
        for (let file = 0; file < 30; file += 1) {
          const lines = ['from session import restore_session', ''];
          for (let call = 0; call < 10; call += 1)
            lines.push(
              `def caller_${call}():`,
              `    return restore_session("t${file}-${call}", credentials={"n": ${call}})`,
              '',
            );
          files[`pkg/callers_${file}.py`] = EffectArray.join(lines, '\n');
        }
        for (let test = 0; test < 40; test += 1)
          files[`tests/test_session_${test}.py`] =
            `from session import restore_session\n\ndef test_restore_${test}():\n    assert restore_session("t${test}") == "t${test}"\n`;
        return withIndexedFixture(files, ({contract}) =>
          Effect.gen(function* () {
            const evidence = yield* contract({symbol: 'restore_session'});
            expect(evidence.callers.total).toBe(300);
            expect(evidence.tests.total).toBe(40);
            expect(evidence.callers.sites.length).toBeLessThanOrEqual(12);
            expect(evidence.tests.entries.length).toBeLessThanOrEqual(8);
            expect(evidence.callers.omitted).toBe(300 - evidence.callers.sites.length);
            expect(evidence.tests.omitted).toBe(40 - evidence.tests.entries.length);
            const rendered = renderCodeGraphContractEvidence(evidence);
            expect(new TextEncoder().encode(rendered).byteLength).toBeLessThanOrEqual(
              CODE_GRAPH_CONTRACT_MAXIMUM_TOKENS * AGENT_RESPONSE_ESTIMATED_BYTES_PER_TOKEN,
            );
            expect(rendered).toContain('Callers: 300 resolved call sites');
            expect(rendered).toContain('40 referencing sites');
            const json = yield* contract({symbol: 'restore_session', output: 'json', maximumTokens: 600});
            expect(new TextEncoder().encode(JSON.stringify(json)).byteLength).toBeLessThanOrEqual(
              600 * AGENT_RESPONSE_ESTIMATED_BYTES_PER_TOKEN,
            );
            expect(json.callers.omitted).toBe(300 - json.callers.sites.length);
            const long = yield* contract({
              symbol: EffectString.repeat(5_000)('x'),
              maximumTokens: 800,
              notes: ['Graph snapshot is not HEAD.'],
              output: 'text-and-json',
            });
            const longBytes =
              new TextEncoder().encode(renderCodeGraphContractEvidence(long)).byteLength +
              new TextEncoder().encode(JSON.stringify(long)).byteLength;
            expect(longBytes).toBeLessThanOrEqual(800 * AGENT_RESPONSE_ESTIMATED_BYTES_PER_TOKEN);
            expect(long.selector.value.length).toBeLessThan(300);
            expect(long.warnings[0]).toContain('did not match an indexed declaration');
            expect(long.warnings[1]).toBe('Graph snapshot is not HEAD.');
          }),
        );
      },
      120_000,
    );

    it.effect(
      'marks a caller file edited after indexing as stale and shows no text for it',
      () =>
        withIndexedFixture({'session.py': SESSION_PY, 'callers.py': CALLERS_PY}, ({contract, write}) =>
          Effect.gen(function* () {
            yield* write('callers.py', `${CALLERS_PY}\n# edited after indexing\n`);
            const evidence = yield* contract({symbol: 'restore_session'});
            expect(evidence.callers.total).toBe(6);
            for (const site of evidence.callers.sites) {
              expect(site.stale).toBe(true);
              expect(site.text).toBeUndefined();
            }
            expect(renderCodeGraphContractEvidence(evidence)).toContain('[stale: file changed since indexing]');
          }),
        ),
      60_000,
    );

    it.effect(
      'finds value uses at their current lines in an importing file that changed after indexing',
      () => {
        const user =
          "import {marker as found} from './marker';\nexport const strip = (text: string) => text.replace(found, '');\n";
        return withIndexedFixture(
          {'src/marker.ts': 'export const marker = /a/g;\n', 'src/edited.ts': user, 'src/moved.ts': user},
          ({contract, write}) =>
            Effect.gen(function* () {
              yield* write('src/edited.ts', `// edited\n\n${EffectString.replaceAll('found', 'renamed')(user)}`);
              yield* write('src/moved.ts', EffectString.replace('./marker', './other')(user));
              const evidence = yield* contract({symbol: 'marker'});
              expect(evidence.uses.sites).toEqual([
                expect.objectContaining({path: 'src/edited.ts', line: 4, name: 'marker'}),
              ]);
            }),
        );
      },
      60_000,
    );

    it.effect(
      'lists structural covering tests from two test files with their declaration and line',
      () =>
        withIndexedFixture(
          {
            'session.py': SESSION_PY,
            'tests/test_restore.py':
              'from session import restore_session\n\ndef test_restores_token():\n    assert restore_session("a") == "a"\n',
            'session_test.py':
              'import session\nfrom session import restore_session\n\nclass TestSession:\n    def test_with_credentials(self):\n        value = restore_session("b", credentials={})\n        assert value == "b"\n',
          },
          ({contract}) =>
            Effect.gen(function* () {
              const evidence = yield* contract({symbol: 'restore_session'});
              expect(evidence.callers.total).toBe(0);
              expect(evidence.tests.total).toBe(2);
              expect(evidence.tests.label).toBe('structural');
              const byPath = new Map(EffectArray.map(evidence.tests.entries, entry => [entry.path, entry]));
              expect(byPath.get('tests/test_restore.py')).toMatchObject({
                line: 4,
                declaration: 'test_restores_token',
                text: 'assert restore_session("a") == "a"',
                label: 'structural',
              });
              expect(byPath.get('session_test.py')).toMatchObject({
                line: 6,
                text: 'value = restore_session("b", credentials={})',
                label: 'structural',
              });
              expect(byPath.get('session_test.py')?.declaration).toMatch(/test_with_credentials$/u);
              expect(renderCodeGraphContractEvidence(evidence)).toContain('not proof of execution or assertion');
            }),
        ),
      60_000,
    );

    it.effect(
      'flags indirect importers only for a re-exported target or a package entry file',
      () =>
        withIndexedFixture(
          {
            'package.json': '{"name": "@fixture/session", "exports": {".": "./src/index.ts"}}\n',
            'src/session.ts': SESSION_TS,
            'src/index.ts':
              "export {restoreSession} from './session';\nexport function entryPoint(): string {\n  return 'e';\n}\n",
            'src/internal.ts': 'export function internalHelper(): number {\n  return 1;\n}\n',
            'src/callers.ts': `${CALLERS_TS}import {internalHelper} from './internal';\nexport const h = internalHelper();\n`,
          },
          ({contract}) =>
            Effect.gen(function* () {
              const reexported = yield* contract({symbol: 'src/session.ts#restoreSession'});
              expect(reexported.callers.total).toBe(6);
              expect(reexported.unresolvedReasons).toEqual(['indirect-import']);
              const entry = yield* contract({symbol: 'src/index.ts#entryPoint'});
              expect(entry.unresolvedReasons).toEqual(['indirect-import']);
              const internal = yield* contract({symbol: 'src/internal.ts#internalHelper'});
              expect(internal.callers.total).toBe(1);
              expect(internal.mayHaveUnresolvedCalls).toBe(false);
            }),
        ),
      60_000,
    );

    it.effect(
      'flags an unresolved method call through an unknown receiver that spells the target name',
      () =>
        withIndexedFixture(
          {
            'src/session.ts': SESSION_TS,
            'src/callers.ts': CALLERS_TS,
            'src/proxy.ts':
              'export function forward(anyValue: any, token: string): string {\n  return anyValue.restoreSession(token);\n}\n',
            'src/queue.ts':
              'export class Queue {\n  #drain(): number {\n    return 1;\n  }\n  run(other: any): number {\n    return other.#drain();\n  }\n}\n',
          },
          ({contract, lookupUnresolved}) =>
            Effect.gen(function* () {
              const evidence = yield* contract({symbol: 'src/session.ts#restoreSession'});
              expect(evidence.callers.total).toBe(6);
              expect(evidence.mayHaveUnresolvedCalls).toBe(true);
              expect(evidence.unresolvedReasons).toEqual(['unresolved-edge']);
              expect(yield* lookupUnresolved(['drain'])).toBe('found');
              expect(yield* lookupUnresolved(['absentName'])).toBe('absent');
              const resolvedOnly = yield* contract({symbol: 'src/callers.ts#loadCredentials'});
              expect(resolvedOnly.mayHaveUnresolvedCalls).toBe(false);
              const pending = yield* contract({
                symbol: 'src/callers.ts#loadCredentials',
                wrapStore: store => ({...store, lookupUnresolvedEdgeToNames: () => Effect.succeed('index-pending')}),
              });
              expect(pending.unresolvedReasons).toEqual(['unresolved-index-pending']);
              expect(renderCodeGraphContractEvidence(pending)).toContain(
                'unresolved-index-pending: the unresolved-call',
              );
            }),
        ),
      60_000,
    );

    it.effect(
      'leads with an ambiguity warning that asks for path#symbol when a name is declared in two files',
      () =>
        withIndexedFixture(
          {
            'session.py': SESSION_PY,
            'legacy/session.py': SESSION_PY,
          },
          ({contract}) =>
            Effect.gen(function* () {
              const evidence = yield* contract({symbol: 'restore_session'});
              expect(evidence.targets).toHaveLength(2);
              expect(EffectArray.map(evidence.targets, target => target.path)).toEqual(
                expect.arrayContaining(['legacy/session.py', 'session.py']),
              );
              expect(evidence.warnings[0]).toContain('matched 2 declarations');
              expect(evidence.warnings[0]).toContain('path#symbol');
              const narrowed = yield* contract({symbol: 'legacy/session.py#restore_session'});
              expect(narrowed.targets).toHaveLength(1);
              expect(narrowed.warnings).toEqual([]);
            }),
        ),
      60_000,
    );

    it.effect(
      'names the enclosing TypeScript test callback as the test declaration',
      () =>
        withIndexedFixture(
          {
            'src/session.ts': SESSION_TS,
            'src/session.test.ts':
              "import {restoreSession} from './session';\n\ndescribe('session', () => {\n  it('restores a session', () => {\n    expect(restoreSession('t')).toBe('t');\n  });\n});\n",
            'src/each.test.ts':
              "import {restoreSession} from './session';\n\nit.each([['u']])('restores each', token => {\n  expect(restoreSession(token)).toBe(token);\n});\n",
          },
          ({contract}) =>
            Effect.gen(function* () {
              const evidence = yield* contract({symbol: 'restoreSession'});
              expect(evidence.callers.total).toBe(0);
              expect(evidence.tests.entries).toEqual([
                {
                  path: 'src/each.test.ts',
                  line: 4,
                  declaration: `it.each([['u']])("restores each")`,
                  text: 'expect(restoreSession(token)).toBe(token);',
                  label: 'structural',
                },
                {
                  path: 'src/session.test.ts',
                  line: 5,
                  declaration: 'it("restores a session")',
                  text: "expect(restoreSession('t')).toBe('t');",
                  label: 'structural',
                },
              ]);
            }),
        ),
      60_000,
    );

    it.effect(
      'reads call sites of the declarations in a file and flags a value use in a file with no direct call',
      () =>
        withIndexedFixture(
          {
            'session.py': `${SESSION_PY}\ndef end_session(token):\n    return None\n`,
            'app.py':
              'from session import end_session, restore_session\n\ndef run(token):\n    end_session(token)\n    return restore_session(token)\n',
            'dynamic.py':
              'from session import restore_session\n\nHANDLERS = {"restore": restore_session}\n\ndef dispatch(name, token):\n    return HANDLERS[name](token)\n',
          },
          ({contract}) =>
            Effect.gen(function* () {
              const evidence = yield* contract({path: 'session.py'});
              expect(evidence.selector).toEqual({kind: 'file', value: 'session.py'});
              expect(
                EffectArray.sort(
                  EffectArray.map(evidence.targets, target => target.qualifiedName),
                  Order.String,
                ),
              ).toEqual(['end_session', 'restore_session']);
              expect(
                EffectArray.sort(
                  EffectArray.map(evidence.callers.sites, site => site.text ?? ''),
                  Order.String,
                ),
              ).toEqual(['end_session(token)', 'restore_session(token)']);
              expect(evidence.mayHaveUnresolvedCalls).toBe(true);
              expect(evidence.unresolvedReasons).toEqual(['value-reference']);
              const asQuery = yield* contract({query: 'session.py'});
              expect(asQuery.selector).toEqual({kind: 'file', value: 'session.py'});
              const dotted = yield* contract({query: 'end_session'});
              expect(dotted.selector.kind).toBe('symbol');
              expect(dotted.unresolvedReasons).toEqual([]);
              const unindexed = yield* contract({query: 'session.restore'});
              expect(unindexed.selector).toEqual({kind: 'symbol', value: 'session.restore'});
            }),
        ),
      60_000,
    );
  });
});
