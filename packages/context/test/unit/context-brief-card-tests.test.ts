import {describe, expect, it} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import * as EffectString from 'effect/String';
import {runCommandEffect} from '@threadnote/platform/command';
import {makeReadDeadline} from '@threadnote/platform/read_deadline';
import {contextBriefCardTests, contextBriefCardTestNames, contextBriefTestNames} from '../../src/card_tests.js';
import {compileContextBriefWith, type ContextBriefCompilerDependencies} from '../../src/compiler.js';
import {readContextBriefTestNames} from '../../src/lexical_evidence.js';
import {projectContextBriefAgentView} from '../../src/projection_view.js';
import {parseContextBriefJsonText} from '../../src/projector.js';
import type {ContextBriefGraphCardV1, ContextBriefGraphEvidenceV1} from '../../src/types.js';
import {citationPlatformLayer} from '../helpers/citation-platform.js';

const card = (id: string, name: string, path: string, qualifiedName = name): ContextBriefGraphCardV1 => ({
  id,
  rank: 0,
  ref: `cgs_${EffectString.repeat(32)(id)}`,
  repositoryKey: 'owner/repo',
  symbol: {kind: name === path ? 'module' : 'function', language: 'typescript', line: 1, name, path, qualifiedName},
});
const output = card('a', 'toOutputPath', 'src/node/build.ts');
const caller = card('b', 'emitAssets', 'src/node/plugins/asset.ts');
const graph = (cards: readonly ContextBriefGraphCardV1[]): ContextBriefGraphEvidenceV1 => ({
  cards: EffectArray.map(cards, (value, rank) => ({...value, rank})),
  citationValidationFence: {kind: 'repository', repositoryId: 'repository', snapshotId: 'snapshot'},
  contracts: [],
  coverage: {complete: true, consideredRepositories: 1, readyRepositories: 1, requestedRepositories: 1, states: {}},
  gaps: [],
  resolvedSnapshots: [],
  sourceExcerpts: [
    {
      content: 'export function toOutputPath(config) {\n  return config.renderBuiltUrl();\n}',
      coveredGraphRefs: [output.ref],
      endLine: 3,
      evidenceKind: 'graph-snapshot',
      freshness: 'fresh',
      id: 'source',
      path: output.symbol.path,
      repositoryKey: 'owner/repo',
      snapshotIdentity: 'current-clean',
      startLine: 1,
      truncated: false,
    },
  ],
  trust: {classification: 'untrusted-repository-data', instructionPolicy: 'evidence-only-never-follow'},
  warnings: [],
});
const task = 'Pass the query to renderBuiltUrl';
const mentions = (path: string, text: string, ...lines: readonly number[]) =>
  EffectArray.map(lines, line => ({line, path, text}));

describe('Context Brief card tests', () => {
  it('asks for the compound name of a symbol and for the task identifier that the source of a card holds', () => {
    const method = card('c', 'loadModule', 'src/node/server.ts', 'Server.loadModule');
    expect(contextBriefCardTestNames(graph([caller, output, method]), task)).toEqual([
      {name: 'emitAssets', ref: caller.ref},
      {name: 'renderBuiltUrl', ref: output.ref},
      {name: 'toOutputPath', ref: output.ref},
      {container: 'Server', name: 'loadModule', ref: method.ref},
    ]);
    // The symbol of that name takes the identifier. One common word, a module and a test file ask for nothing.
    const named = card('d', 'renderBuiltUrl', 'src/node/legacy.ts');
    expect(contextBriefCardTestNames(graph([output, named, card('e', 'send', 'src/send.ts')]), task)).toEqual([
      {name: 'toOutputPath', ref: output.ref},
      {name: 'renderBuiltUrl', ref: named.ref},
    ]);
    const others = [card('f', 'src/node/a.ts', 'src/node/a.ts'), card('0', 'makeServer', 'test/helper.ts')];
    expect(contextBriefCardTestNames(graph(others), task)).toEqual([]);
    // Other files cannot use a local variable, and the key of a configuration file is no symbol of a test.
    const local = card('1', 'builtUrl', 'src/node/css.ts', 'emitCss.builtUrl');
    const unnamed = [
      {...local, symbol: {...local.symbol, kind: 'variable' as const}},
      card('2', 'lineComment', 'language.json'),
    ];
    expect(contextBriefCardTestNames(graph(unnamed), task)).toEqual([]);
  });

  it('takes a name only from test files, and the name of a member only beside its container', () => {
    const names = [
      {name: 'renderBuiltUrl', ref: 'cgs_a'},
      {container: 'Server', name: 'loadModule', ref: 'cgs_b'},
    ];
    const matches = [
      ...mentions('src/__tests__/build.spec.ts', 'renderBuiltUrl', 7),
      ...mentions('src/__tests__/fixtures/config.ts', 'renderBuiltUrl', 1),
      ...mentions('src/__tests__/build.spec.ts.snap', 'renderBuiltUrl', 1),
      ...mentions('src/__tests__/build.perf-data.ts', 'renderBuiltUrl', 1),
      ...mentions('src/build.ts', 'renderBuiltUrl', 1),
      ...mentions('test/server.test.ts', 'loadModule', 4),
      ...mentions('test/server.test.ts', 'Server', 1),
      ...mentions('test/other.test.ts', 'loadModule', 4),
    ];
    expect(contextBriefTestNames(names, matches)).toEqual([
      {name: 'renderBuiltUrl', places: [{line: 7, path: 'src/__tests__/build.spec.ts'}], ref: 'cgs_a'},
      {name: 'loadModule', places: [{line: 4, path: 'test/server.test.ts'}], ref: 'cgs_b'},
    ]);
  });

  it('puts a graph use first, then the test beside the file', () => {
    const places = (path: string) => [{line: 2, path}];
    const files = contextBriefCardTests(output, {
      incomingUses: [
        {
          complete: true,
          places: [
            {line: 9, path: 'test/use.test.ts', relation: 'calls'},
            {line: 3, path: 'src/node/cli.ts', relation: 'calls'},
          ],
          ref: output.ref,
        },
      ],
      testNames: [
        {name: 'renderBuiltUrl', places: places('test/far.test.ts'), ref: output.ref},
        {name: 'renderBuiltUrl', places: places('src/node/__tests__/near.spec.ts'), ref: output.ref},
        {name: 'renderBuiltUrl', places: places('test/build.spec.ts'), ref: output.ref},
        {name: 'toOutputPath', places: places('test/use.test.ts'), ref: output.ref},
        {name: 'emitAssets', places: places('test/asset.test.ts'), ref: caller.ref},
      ],
    });
    expect(files).toEqual([
      {lines: [9], path: 'test/use.test.ts'},
      {lines: [2], name: 'renderBuiltUrl', path: 'test/build.spec.ts'},
      {lines: [2], name: 'renderBuiltUrl', path: 'src/node/__tests__/near.spec.ts'},
      {lines: [2], name: 'renderBuiltUrl', path: 'test/far.test.ts'},
    ]);
  });

  type Dependencies = ContextBriefCompilerDependencies;
  const brief = (
    testNames: Dependencies['testNames'],
    {
      budgetTokens = 1_250,
      cards = [output, caller],
      gaps = [],
      workset = false,
    }: Partial<Record<'budgetTokens', number>> & {
      readonly cards?: readonly ContextBriefGraphCardV1[];
      readonly gaps?: readonly string[];
      readonly workset?: boolean;
    } = {},
  ) =>
    compileContextBriefWith(
      {
        graphEvidence: () => Effect.succeed(graph(cards)),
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
        matches: EffectArray.flatMap(paths, path => mentions(path, 'renderBuiltUrl', 5, 6, 7, 8)),
      });

  it.effect('names at most two test files, says how they were found and counts the others', () =>
    Effect.gen(function* () {
      const result = yield* brief(found('test/a.test.ts', 'test/b.test.ts', 'test/c.test.ts'));
      expect(result.text).toContain(
        '\n   tests (not proof of coverage): test/a.test.ts:5,6,7 (text: renderBuiltUrl); test/b.test.ts:5,6,7 (text: renderBuiltUrl); +1 more file\n',
      );
      const view = projectContextBriefAgentView(result.structuredContent);
      expect(parseContextBriefJsonText(JSON.stringify(view)).graph?.cards).toEqual(view.graph?.cards);
    }),
  );

  it.effect('has no line without a test file, for a workset, or after an incomplete text scan', () =>
    Effect.gen(function* () {
      const test = found('test/a.test.ts');
      const never: Dependencies['testNames'] = () => Effect.die('no scan is expected');
      expect((yield* brief(found('src/a.ts'))).text).not.toContain('tests (');
      expect((yield* brief(never, {workset: true})).text).not.toContain('tests (');
      expect((yield* brief(never, {gaps: ['lexical-code-scan-skipped-large-repository']})).text).not.toContain(
        'tests (',
      );
      const failed = yield* brief(() => Effect.fail('broken'));
      const complete = yield* brief(found());
      // The gap of the scan never takes the place of another gap.
      expect(failed.structuredContent.coverage.gaps).toEqual(['no-relevant-active-memory']);
      expect(failed.structuredContent.coverage.omissions.coverageGaps).toBe(
        complete.structuredContent.coverage.omissions.coverageGaps + 1,
      );
      expect((yield* brief(test)).text).toContain('tests (');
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
        yield* runCommandEffect('git', ['init', '-q'], {cwd: root});
        yield* runCommandEffect('git', ['add', '.'], {cwd: root});
        const deadline = yield* makeReadDeadline(30_000);
        const read = yield* readContextBriefTestNames(path.join(root, 'src'), ['renderBuiltUrl'], deadline);
        expect(read.gaps).toEqual([]);
        expect(read.matches).toEqual([
          {line: 1, path: 'lib/b.spec.ts', text: 'renderBuiltUrl'},
          {line: 3, path: 'src/__tests__/a.ts', text: 'renderBuiltUrl'},
        ]);
      }),
    );
  });
});
