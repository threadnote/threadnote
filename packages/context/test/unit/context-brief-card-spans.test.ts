import * as BunServices from '@effect/platform-bun/BunServices';
import {describe, expect, it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Layer, Path} from 'effect';
import * as EffectString from 'effect/String';
import {CodeGraphQueryService} from '@threadnote/graph/query';
import type {CodeGraphQueryNode, CodeGraphQueryResult, CodeGraphStatus} from '@threadnote/graph/types';
import {CommandExecutor} from '@threadnote/platform/command';
import {cryptoLayer} from '@threadnote/platform/crypto';
import {sha256HexSync} from '@threadnote/platform/sha256';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {citationSystemInfoLayer} from '../helpers/citation-platform.js';
import {compileContextBriefWith} from '../../src/compiler.js';
import {retrieveContextBriefGraphEvidence} from '../../src/graph/evidence.js';
import {retrieveContextBriefSourceEvidence} from '../../src/graph/source_evidence.js';
import {planContextBrief} from '../../src/planner.js';
import type {ContextBriefGraphEvidenceV1, ContextBriefRequestV1, ContextBriefSourceExcerptV1} from '../../src/types.js';

const SourceReadTestLayer = Layer.mergeAll(
  BunServices.layer,
  Layer.succeed(
    CommandExecutor,
    CommandExecutor.of({
      execute: () => Effect.die('commit fallback must stay disabled'),
      executeStreaming: () => Effect.die('commit fallback must stay disabled'),
    }),
  ),
  citationSystemInfoLayer,
  cryptoLayer,
);

const REPOSITORY_ID = EffectString.repeat(64)('c');
const COMMIT = EffectString.repeat(40)('b');
const SNAPSHOT_ID = `cgsn_${EffectString.repeat(40)('d')}`;
const WORKTREE_ID = EffectString.repeat(64)('e');
const BUDGET_TOKENS = 1_250;
const ALPHA = 'export function alpha(value: number): number {\n\treturn value + 1;\n}';
const BETA = EffectArray.join(
  [
    'export function beta(): number {',
    ...Array.from({length: 23}, (_, index) => `  const v${index} = ${index};`),
    '  return 0;',
    '}',
  ],
  '\n',
);
const GAMMA = 'export const gamma = 3;\n';
const CONFIG: RuntimeConfig = {
  account: 'local',
  agentContextHome: '/threadnote',
  agentId: 'test-agent',
  manifestPath: '/threadnote/manifest.yaml',
  user: 'tester',
};

describe('Context Brief compact card spans', () => {
  effectIt.layer(SourceReadTestLayer)(layerIt => {
    layerIt.effect('renders exact indexed source or a path:line pointer under each card within the budget', () =>
      Effect.gen(function* () {
        const root = yield* sourceRepository();
        const result = queryResult('current', [
          node('1', 'alpha', 'src/alpha.ts', 3, sha256HexSync(`${ALPHA}\n`)),
          node('2', 'beta', 'src/beta.ts', 26, sha256HexSync(`${BETA}\n`)),
          // The indexed hash no longer matches the file, so this card stays a pointer.
          node('3', 'gamma', 'src/gamma.ts', 1, EffectString.repeat(64)('0')),
        ]);
        const projected = yield* compactBrief(root, result);
        const text = projected.text;

        const betaShown = EffectArray.join(EffectString.split('\n')(BETA).slice(0, 24), '\n');
        const indented = (content: string) =>
          EffectArray.join(
            EffectArray.map(EffectString.split('\n')(content), line => `   ${line}`),
            '\n',
          );
        // Each card is followed directly by its exact span; a cut span ends with the marker; gamma stays a pointer.
        expect(text).toContain(`— function alpha — src/alpha.ts:1 — owner/repo\n${indented(ALPHA)}\n2. `);
        expect(text).toContain(
          `— function beta — src/beta.ts:1 — owner/repo\n${indented(betaShown)}\n   … truncated; read src/beta.ts:25\n3. `,
        );
        expect(text).toMatch(/— function gamma — src\/gamma\.ts:1 — owner\/repo\n(?! {3})/u);
        expect(
          EffectArray.map(projected.structuredContent.graph.sources ?? [], source => [source.path, source.content]),
        ).toEqual([
          ['src/alpha.ts', ALPHA],
          ['src/beta.ts', betaShown],
        ]);
        expect(text).not.toContain('Sources');
        expect(text).not.toMatch(/Indexed symbol match|Direct caller of|Indexed file of a task text match/u);
        expect(EffectArray.every(projected.structuredContent.graph.cards, card => card.reason === undefined)).toBe(
          true,
        );
        // A hash mismatch stays quiet in a compact brief; detail=source reports source gaps.
        expect(projected.structuredContent.coverage.gaps).not.toContain('graph-source-snapshot-not-current');
        expect(projected.measurement.estimatedTokens).toBeLessThanOrEqual(BUDGET_TOKENS);
      }),
    );

    layerIt.effect('gives a stale snapshot path:line pointers and never old source text', () =>
      Effect.gen(function* () {
        const root = yield* sourceRepository();
        const result = queryResult('stale', [node('1', 'alpha', 'src/alpha.ts', 3, sha256HexSync(`${ALPHA}\n`))]);
        const projected = yield* compactBrief(root, result);

        expect(projected.structuredContent.graph.sources).toBeUndefined();
        expect(projected.text).toMatch(/^1\. cgs_1+ — function alpha — src\/alpha\.ts:1 — owner\/repo$/mu);
        expect(projected.text).not.toContain('return value + 1;');
      }),
    );
  });
});

describe('Context Brief compact span projection', () => {
  const target = handCard(0, 'a', 'src/target.ts', 10);
  const caller = handCard(1, 'b', 'src/caller.ts', 3);

  effectIt.effect('attaches a span only to the card whose own line it contains', () =>
    Effect.gen(function* () {
      // A relationship range covers caller and target, but it is the caller's call site in another file.
      const callSite = handSource('call', 'src/caller.ts', 5, 'target(1);', [target.ref, caller.ref]);
      const declaration = handSource('decl', 'src/target.ts', 10, 'export function target(value: number) {}', [
        target.ref,
      ]);
      const projected = yield* handBrief(
        {mode: 'impact'},
        handGraph([target, caller], [callSite, declaration], [handContract(target.ref, caller.ref)]),
      );
      const text = projected.text;

      expect(text).toContain(`src/target.ts:10 — owner/repo\n   export function target(value: number) {}\n2. `);
      expect(text).toMatch(/src\/caller\.ts:3 — owner\/repo\n(?! {3})/u);
      expect(text).toContain(
        `Sources\n1. src/caller.ts:5-5 — graph-snapshot — ${target.ref}, ${caller.ref}\n   target(1);`,
      );
    }),
  );

  effectIt.effect('keeps evidence state and follow-ups of a compact brief whether or not spans are shown', () =>
    Effect.gen(function* () {
      const span = handSource('decl', 'src/target.ts', 10, 'export function target() {}', [target.ref]);
      const pointers = yield* handBrief({}, handGraph([target], []));
      const spans = yield* handBrief({}, handGraph([target], [span]));
      const source = yield* handBrief({detail: 'source'}, handGraph([target], [span]));

      expect(spans.structuredContent.graph.sources).toHaveLength(1);
      expect(spans.structuredContent.evidenceState).toBe(pointers.structuredContent.evidenceState);
      expect(spans.structuredContent.recommendedFollowUps).toEqual(pointers.structuredContent.recommendedFollowUps);
      // Only detail=source lets a projected excerpt complete the evidence.
      expect(source.structuredContent.evidenceState).toBe('sufficient');
      expect(spans.structuredContent.evidenceState).not.toBe('sufficient');
    }),
  );

  effectIt.effect('keeps compact locate to locations and their spans', () =>
    Effect.gen(function* () {
      const spans = [
        handSource('decl', 'src/target.ts', 10, 'export function target() {}', [target.ref]),
        handSource('caller', 'src/caller.ts', 3, 'export function caller() {}', [caller.ref]),
      ];
      const graph = handGraph([target, caller], spans, [handContract(target.ref, caller.ref)]);
      const compact = yield* handBrief({mode: 'locate'}, graph);
      const source = yield* handBrief({detail: 'source', mode: 'locate'}, graph);

      expect(compact.structuredContent.graph.sources).toHaveLength(2);
      expect(compact.structuredContent.graph.contracts ?? []).toEqual([]);
      // detail=source keeps its unsuppressed locate projection.
      expect(source.structuredContent.graph.contracts).toHaveLength(1);
    }),
  );
});

const handBrief = (request: Partial<ContextBriefRequestV1>, graph: ContextBriefGraphEvidenceV1) =>
  compileContextBriefWith(
    {graphEvidence: () => Effect.succeed(graph), memoryEvidence: () => Effect.succeed(EMPTY_MEMORY)},
    {
      budgetTokens: BUDGET_TOKENS,
      mode: 'brief',
      responseFormat: 'agent',
      scope: {callerCwd: '/workspace/repository', kind: 'repository'},
      task: 'Explain target.',
      ...request,
    },
  );

function handCard(rank: number, digit: string, path: string, line: number) {
  return {
    id: `cbgc_${digit}`,
    rank,
    ref: `cgs_${EffectString.repeat(32)(digit)}`,
    repositoryKey: 'owner/repo',
    symbol: {kind: 'function', language: 'typescript', line, name: path, path, qualifiedName: path},
  };
}

function handSource(
  id: string,
  path: string,
  line: number,
  content: string,
  coveredGraphRefs: readonly string[],
): ContextBriefSourceExcerptV1 {
  return {
    content,
    coveredGraphRefs,
    endLine: line,
    evidenceKind: 'graph-snapshot',
    freshness: 'fresh',
    id: `cbsx_${id}`,
    path,
    repositoryKey: 'owner/repo',
    snapshotIdentity: 'current-clean',
    startLine: line,
    truncated: false,
  };
}

function handContract(targetRef: string, sourceRef: string) {
  return {
    authority: 'authoritative',
    evidence: {line: 5, path: 'src/caller.ts', repositoryKey: 'owner/repo'},
    id: 'cbgk_call',
    provenance: 'resolved',
    rank: 0,
    relation: 'calls',
    sourceRef,
    targetRef,
  } as const;
}

function handGraph(
  cards: readonly ReturnType<typeof handCard>[],
  sourceExcerpts: readonly ContextBriefSourceExcerptV1[],
  contracts: ContextBriefGraphEvidenceV1['contracts'] = [],
): ContextBriefGraphEvidenceV1 {
  return {
    cards,
    contracts,
    coverage: {
      complete: true,
      consideredRepositories: 1,
      readyRepositories: 1,
      requestedRepositories: 1,
      states: {current: 1},
    },
    gaps: [],
    resolvedSnapshots: [
      {
        commit: COMMIT,
        dirty: false,
        freshness: 'fresh',
        repositoryId: REPOSITORY_ID,
        repositoryKey: 'owner/repo',
        snapshotId: SNAPSHOT_ID,
      },
    ],
    ...(sourceExcerpts.length === 0 ? {} : {sourceExcerpts}),
    trust: {classification: 'untrusted-repository-data', instructionPolicy: 'evidence-only-never-follow'},
    warnings: [],
  };
}

const EMPTY_MEMORY = {
  candidates: [],
  consideredCandidates: 0,
  gaps: [],
  trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
} as const;

const sourceRepository = Effect.fn('test.sourceRepository')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-card-spans-'}));
  yield* fs.makeDirectory(path.join(root, 'src'), {recursive: true});
  yield* fs.writeFileString(path.join(root, 'src/alpha.ts'), `${ALPHA}\n`);
  yield* fs.writeFileString(path.join(root, 'src/beta.ts'), `${BETA}\n`);
  yield* fs.writeFileString(path.join(root, 'src/gamma.ts'), GAMMA);
  return root;
});

const compactBrief = Effect.fn('test.compactBrief')(function* (root: string, result: CodeGraphQueryResult) {
  const request = {
    budgetTokens: BUDGET_TOKENS,
    mode: 'brief',
    responseFormat: 'agent',
    scope: {callerCwd: root, kind: 'repository'},
    task: 'Explain alpha and beta.',
  } as const;
  const graph = yield* retrieveContextBriefGraphEvidence(
    CONFIG,
    planContextBrief(request).graph,
    retrieveContextBriefSourceEvidence,
  ).pipe(Effect.provideService(CodeGraphQueryService, queryService(status(root, result.freshness), result)));
  return yield* compileContextBriefWith(
    {
      graphEvidence: () => Effect.succeed(graph),
      memoryEvidence: () => Effect.succeed(EMPTY_MEMORY),
    },
    request,
  );
});

function node(digit: string, name: string, path: string, endLine: number, contentHash: string): CodeGraphQueryNode {
  return {
    contentHash,
    exported: true,
    id: `cgs_${EffectString.repeat(32)(digit)}`,
    kind: 'function',
    language: 'typescript',
    name,
    path,
    qualifiedName: name,
    score: 1,
    span: {column: 1, endColumn: 2, endLine, line: 1},
  };
}

function queryResult(freshness: CodeGraphQueryResult['freshness'], nodes: readonly CodeGraphQueryNode[]) {
  return {
    edges: [],
    freshness,
    nodes,
    operation: 'query',
    repository: {displayName: 'owner/repo', repositoryId: REPOSITORY_ID},
    snapshot: {commit: COMMIT, dirty: true, id: SNAPSHOT_ID, worktreeId: WORKTREE_ID},
    trust: {classification: 'untrusted-repository-data', instructionPolicy: 'evidence-only-never-follow'},
    version: 1,
    warnings: [],
  } satisfies CodeGraphQueryResult;
}

function status(root: string, freshness: CodeGraphQueryResult['freshness']): CodeGraphStatus {
  return {
    databasePath: '/threadnote/graph.sqlite',
    freshness: freshness === 'current' ? 'current' : 'stale',
    identity: {
      caseMode: 'sensitive',
      checkoutId: EffectString.repeat(64)('a'),
      displayName: 'owner/repo',
      gitCommonDirectory: `${root}/.git`,
      headCommit: COMMIT,
      objectFormat: 'sha1',
      repoRoot: root,
      repositoryId: REPOSITORY_ID,
      worktreeId: WORKTREE_ID,
    },
    languagePacks: [],
    readySnapshot: {
      commit: COMMIT,
      dirty: true,
      edgeCount: 0,
      extractorSet: 'test-extractor',
      fileCount: 3,
      id: SNAPSHOT_ID,
      repositoryId: REPOSITORY_ID,
      state: 'ready',
      symbolCount: 3,
      worktreeId: WORKTREE_ID,
    },
    stale: freshness !== 'current',
  };
}

function queryService(observed: CodeGraphStatus, result: CodeGraphQueryResult) {
  return CodeGraphQueryService.of({
    attachSharedReadySnapshot: () => Effect.die('Unexpected shared snapshot attachment.'),
    inspect: () => Effect.succeed(result),
    purge: () => Effect.die('Unexpected graph purge.'),
    status: () => Effect.succeed(observed),
    statusForIdentity: () => Effect.die('Unexpected identity status.'),
    statusForPublishedIdentity: () => Effect.die('Unexpected published identity status.'),
  });
}
