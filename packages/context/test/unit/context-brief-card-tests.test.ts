import {describe, expect, it} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import {runCommandEffect} from '@threadnote/platform/command';
import {makeReadDeadline} from '@threadnote/platform/read_deadline';
import {contextBriefCardTests, contextBriefTestScan, contextBriefTextTests} from '../../src/card_tests.js';
import {compileContextBriefWith, type ContextBriefCompilerDependencies} from '../../src/compiler.js';
import {readContextBriefTestNames} from '../../src/lexical_evidence.js';
import {projectContextBriefAgentView} from '../../src/projection_view.js';
import {parseContextBriefJsonText} from '../../src/projector.js';
import type {ContextBriefGraphCardV1, ContextBriefGraphEvidenceV1} from '../../src/types.js';
import {citationPlatformLayer} from '../helpers/citation-platform.js';

type Symbol = ContextBriefGraphCardV1['symbol'];
const card = (id: string, name: string, path: string, symbol: Partial<Symbol> = {}, endLine = 3) => ({
  endLine,
  id,
  rank: 0,
  ref: `cgs_${EffectString.repeat(32)(id)}`,
  repositoryKey: 'owner/repo',
  symbol: {
    kind: name === path ? 'module' : 'function',
    language: 'typescript',
    line: 1,
    name,
    path,
    qualifiedName: name,
    ...symbol,
  },
});
const output = card('a', 'toOutputPath', 'src/node/build.ts');
const caller = card('b', 'emitAssets', 'src/node/plugins/asset.ts');
const graph = (
  cards: readonly ContextBriefGraphCardV1[],
  incomingUses: ContextBriefGraphEvidenceV1['incomingUses'] = [],
): ContextBriefGraphEvidenceV1 => ({
  cards: EffectArray.map(cards, (value, rank) => ({...value, rank})),
  citationValidationFence: {kind: 'repository', repositoryId: 'repository', snapshotId: 'snapshot'},
  contracts: [],
  coverage: {complete: true, consideredRepositories: 1, readyRepositories: 1, requestedRepositories: 1, states: {}},
  gaps: [],
  incomingUses,
  resolvedSnapshots: [],
  trust: {classification: 'untrusted-repository-data', instructionPolicy: 'evidence-only-never-follow'},
  warnings: [],
});
const task = 'Pass the query to renderBuiltUrl';
const mentions = (path: string, text: string, ...lines: readonly number[]) =>
  EffectArray.map(lines, line => ({line, path, text}));
const testPlaces = (ref: string, ...paths: readonly string[]) => ({
  complete: true,
  places: EffectArray.map(paths, path => ({line: 9, path, relation: 'calls' as const})),
  ref,
});

describe('Context Brief card tests', () => {
  /** Paths of the text tests of each card, by the id of the card. */
  const textTests = (
    cards: readonly ContextBriefGraphCardV1[],
    ...matches: readonly (readonly ReturnType<typeof mentions>[number][])[]
  ) =>
    EffectRecord.fromEntries(
      EffectArray.map(contextBriefTextTests(graph(cards), task, EffectArray.flatten(matches)), ({files, ref}) => [
        EffectString.takeRight(1)(ref),
        EffectArray.map(files, ({path}) => path),
      ]),
    );
  const test = mentions('test/url.test.ts', 'renderBuiltUrl', 7);

  it('gives a task identifier to the card whose own lines hold it', () => {
    const use = mentions(output.symbol.path, 'renderBuiltUrl', 2);
    expect(textTests([caller, output], test, use)).toEqual({a: ['test/url.test.ts'], b: []});
    expect(textTests([{...output, symbol: {...output.symbol, kind: 'section'}}], test, use)).toEqual({});
    // Nobody is known to use the name, or only a sibling method after the end of the card does.
    expect(textTests([output], test)).toEqual({a: []});
    expect(textTests([output], test, mentions(output.symbol.path, 'renderBuiltUrl', 4))).toEqual({a: []});
    // The symbol of that name comes before its users, and a local variable comes after them.
    const named = card('d', 'renderBuiltUrl', 'src/node/legacy.ts');
    const own = mentions(named.symbol.path, 'renderBuiltUrl', 1);
    expect(textTests([output, named], test, use, own)).toEqual({a: [], d: ['test/url.test.ts']});
    const variable = (qualifiedName: string) => ({
      ...named,
      symbol: {...named.symbol, kind: 'variable', qualifiedName},
    });
    expect(textTests([variable('emit.renderBuiltUrl'), output], test, use, own)).toEqual({
      a: ['test/url.test.ts'],
      d: [],
    });
    expect(textTests([output, variable('Hooks.renderBuiltUrl')], test, use, own)).toEqual({
      a: [],
      d: ['test/url.test.ts'],
    });
  });

  it('takes the own compound name of a card only from the test beside its file', () => {
    const service = card('c', 'OrderService', 'orders/OrderService.java', {
      qualifiedName: 'com.acme.orders.OrderService',
    });
    const name = (...paths: readonly string[]) => EffectArray.flatMap(paths, path => mentions(path, 'OrderService', 3));
    expect(textTests([service], name('test/OrderServiceTest.java', 'test/CartTest.java', 'orders/Cart.java'))).toEqual({
      c: ['test/OrderServiceTest.java'],
    });
    const local = card('e', 'builtUrl', 'src/css.ts', {kind: 'variable', qualifiedName: 'emitCss.builtUrl'});
    // A symbol of a test file does not name its own file.
    const helper = card('0', 'makeServer', 'test/load.test.ts');
    expect(textTests([helper], mentions('test/load.test.ts', 'makeServer', 2))).toEqual({0: []});
    const common = card('f', 'send', 'src/css.ts');
    expect(
      textTests([local, common], mentions('src/css.test.ts', 'builtUrl', 1), mentions('src/css.test.ts', 'send', 2)),
    ).toEqual({e: [], f: []});
  });

  it('counts no fixture, snapshot or configuration file as a test', () => {
    const files = ['test/fixtures/a.ts', 'test/a.ts.snap', 'test/tsconfig.json', 'src/a.ts'];
    expect(
      textTests(
        [output],
        mentions(output.symbol.path, 'renderBuiltUrl', 2),
        EffectArray.flatMap(files, path => mentions(path, 'renderBuiltUrl', 1)),
      ),
    ).toEqual({a: []});
  });

  it('names tests from the text only for a card without a test in the graph, the nearest first', () => {
    const texts = {
      files: EffectArray.map(['test/far.test.ts', 'src/node/near.test.ts', 'test/build.test.ts'], path => ({
        lines: [2],
        name: 'renderBuiltUrl',
        path,
      })),
      ref: output.ref,
    };
    const paths = (uses: ContextBriefGraphEvidenceV1['incomingUses']) =>
      EffectArray.map(
        contextBriefCardTests(output, {...graph([output], uses), textTests: [texts]}).files,
        file => file.path,
      );
    expect(paths([testPlaces(output.ref, 'src/cli.ts')])).toEqual([
      'test/build.test.ts',
      'src/node/near.test.ts',
      'test/far.test.ts',
    ]);
    const used = [testPlaces(output.ref, 'src/cli.ts', 'test/use.test.ts')];
    expect(paths(used)).toEqual(['test/use.test.ts']);
    expect(contextBriefTestScan(graph([output], used), task).names).toEqual([]);
    expect(contextBriefTestScan(graph([output, caller], used), task)).toEqual({
      names: ['renderBuiltUrl', 'toOutputPath', 'emitAssets'],
      paths: [output.symbol.path, caller.symbol.path],
    });
  });

  type Dependencies = ContextBriefCompilerDependencies;
  const brief = (
    testNames: Dependencies['testNames'],
    {
      budgetTokens = 1_250,
      cards = [output, caller],
      gaps = [],
      incomingUses = [],
      workset = false,
    }: Partial<Record<'budgetTokens', number>> & {
      readonly cards?: readonly ContextBriefGraphCardV1[];
      readonly gaps?: readonly string[];
      readonly incomingUses?: ContextBriefGraphEvidenceV1['incomingUses'];
      readonly workset?: boolean;
    } = {},
  ) =>
    compileContextBriefWith(
      {
        graphEvidence: () => Effect.succeed(graph(cards, incomingUses)),
        lexicalEvidence: () =>
          Effect.succeed({
            gaps,
            hits: [{id: 'lexical', line: 2, path: 'src/node/build.ts', rank: 0, terms: ['renderBuiltUrl']}],
          }),
        memoryEvidence: () =>
          Effect.succeed({
            candidates: [],
            consideredCandidates: 0,
            gaps: [],
            trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
          } as const),
        ...(testNames === undefined ? {} : {testNames}),
      },
      {
        budgetTokens,
        mode: 'brief',
        responseFormat: 'agent',
        scope: workset ? {kind: 'workset', name: 'team'} : {callerCwd: '/workspace/repository', kind: 'repository'},
        task,
      },
    );
  const found =
    (...paths: readonly string[]): Dependencies['testNames'] =>
    () =>
      Effect.succeed({
        gaps: [],
        matches: [
          ...mentions(output.symbol.path, 'renderBuiltUrl', 2),
          ...EffectArray.flatMap(paths, path => mentions(path, 'renderBuiltUrl', 5, 6, 7, 8, 9)),
        ],
      });

  it.effect('names at most two test files, says how they were found and counts the other places', () =>
    Effect.gen(function* () {
      const result = yield* brief(found('test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts'));
      expect(result.text).toContain(
        '\n   tests at least (not proof of coverage): test/a.test.ts:5,6,7,8 (text: renderBuiltUrl); test/b.test.ts:5,6,7,8 (text: renderBuiltUrl); +7 more\n',
      );
      const view = projectContextBriefAgentView(result.structuredContent);
      expect(parseContextBriefJsonText(JSON.stringify(view)).graph?.cards).toEqual(view.graph?.cards);
      const [first] = view.graph?.cards ?? [];
      const file = first?.tests?.files[0];
      for (const files of [[], [{...file, lines: []}], [{...file, lines: [0]}], [{...file, extra: 1}]]) {
        const cards = [{...first, tests: {files}}];
        expect(() => parseContextBriefJsonText(JSON.stringify({...view, graph: {...view.graph, cards}}))).toThrow();
      }
    }),
  );

  it.effect('names a test that uses the symbol once, not also among the uses', () =>
    Effect.gen(function* () {
      const uses = testPlaces(output.ref, 'src/cli.ts', 'test/a.test.ts');
      const {text} = yield* brief(undefined, {incomingUses: [uses]});
      expect(text).toContain(
        '\n   used in: src/cli.ts:9\n   tests (not proof of coverage): test/a.test.ts:9 (graph use)\n',
      );
    }),
  );

  it.effect('has no line without a test file, for a workset, or after an incomplete text scan', () =>
    Effect.gen(function* () {
      const test = found('test/a.test.ts');
      const never: Dependencies['testNames'] = () => Effect.die('no scan is expected');
      expect((yield* brief(found('src/a.ts'))).text).not.toContain('tests at least (');
      expect((yield* brief(never, {workset: true})).text).not.toContain('tests at least (');
      expect((yield* brief(never, {gaps: ['lexical-code-scan-skipped-large-repository']})).text).not.toContain(
        'tests at least (',
      );
      const failed = yield* brief(() => Effect.fail('broken'));
      const complete = yield* brief(found());
      // The gap of the scan never takes the place of another gap.
      expect(failed.structuredContent.coverage.gaps).toEqual(['no-relevant-active-memory']);
      expect(failed.structuredContent.coverage.omissions.coverageGaps).toBe(
        complete.structuredContent.coverage.omissions.coverageGaps + 1,
      );
      expect((yield* brief(test)).text).toContain('tests at least (');
    }),
  );

  it.effect('gives way to the other evidence in a small budget', () =>
    Effect.gen(function* () {
      const long = `test/${EffectString.repeat(1_200)('x')}/a.test.ts`;
      for (const paths of [[long], [long, 'test/b.test.ts']]) {
        const result = yield* brief(found(...paths), {budgetTokens: 800});
        const without = yield* brief(undefined, {budgetTokens: 800});
        const kept = ({structuredContent}: typeof result) => ({
          ...structuredContent,
          graph: {
            ...structuredContent.graph,
            cards: EffectArray.map(structuredContent.graph.cards, ({tests: _tests, ...value}) => value),
          },
        });
        expect(kept(result)).toEqual(kept(without));
        expect(result.measurement.totalBytes).toBeLessThanOrEqual(result.maximumBytes);
      }
    }),
  );

  it.effect('keeps a short module card in a small budget, where a longer card takes the room of other evidence', () =>
    Effect.gen(function* () {
      const file = card('c', output.symbol.path, output.symbol.path);
      const others = EffectArray.map(['d', 'e', 'f'], id => card(id, `other${id}`, `src/node/${id}.ts`));
      const refs = (budgetTokens: number) =>
        brief(undefined, {budgetTokens, cards: [file, caller, ...others]}).pipe(
          Effect.map(({structuredContent}) => EffectArray.map(structuredContent.graph.cards, ({ref}) => ref)),
        );
      expect(yield* refs(800)).toContain(file.ref);
      expect(yield* refs(1_250)).not.toContain(file.ref);
    }),
  );

  it.layer(citationPlatformLayer)(it => {
    it.effect('finds exact whole words in the test files of the whole checkout', () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-test-names-'});
        const write = (file: string, text: string) =>
          fs
            .makeDirectory(path.join(root, path.dirname(file)), {recursive: true})
            .pipe(Effect.andThen(fs.writeFileString(path.join(root, file), text)));
        yield* write('src/__tests__/a.ts', 'renderBuiltUrlLater();\nrenderbuilturl();\nrenderBuiltUrl();\n');
        yield* write('lib/b.spec.ts', 'x.renderBuiltUrl;\n');
        yield* write('src/build.ts', 'renderBuiltUrl();\n');
        yield* write('src/cli.ts', 'renderBuiltUrl();\n');
        yield* write('lib/tests.rs', 'renderBuiltUrl();\n');
        yield* runCommandEffect('git', ['init', '-q'], {cwd: root});
        yield* runCommandEffect('git', ['add', '.'], {cwd: root});
        const deadline = yield* makeReadDeadline(30_000);
        const read = yield* readContextBriefTestNames(
          path.join(root, 'src'),
          {names: ['renderBuiltUrl'], paths: ['src/build.ts']},
          deadline,
        );
        expect(read.gaps).toEqual([]);
        expect(read.matches).toEqual([
          {line: 1, path: 'lib/b.spec.ts', text: 'renderBuiltUrl'},
          {line: 1, path: 'lib/tests.rs', text: 'renderBuiltUrl'},
          {line: 3, path: 'src/__tests__/a.ts', text: 'renderBuiltUrl'},
          {line: 1, path: 'src/build.ts', text: 'renderBuiltUrl'},
        ]);
      }),
    );
  });
});
