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
    ...Array.from({length: 38}, (_, index) => `  const v${index} = ${index};`),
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
          node('2', 'beta', 'src/beta.ts', 41, sha256HexSync(`${BETA}\n`)),
          // The indexed hash no longer matches the file, so this card stays a pointer.
          node('3', 'gamma', 'src/gamma.ts', 1, EffectString.repeat(64)('0')),
        ]);
        const projected = yield* compactBrief(root, result);
        const text = projected.text;

        const alphaLines = EffectString.split('\n')(ALPHA);
        const betaLines = EffectString.split('\n')(BETA);
        const graphLines = linesAfter(text, 'Graph');
        expect(graphLines[0]).toMatch(/^1\. cgs_1+ — function alpha — src\/alpha\.ts:1 — owner\/repo$/u);
        expect(graphLines.slice(1, 4)).toEqual(EffectArray.map(alphaLines, line => `   ${line}`));
        expect(graphLines[4]).toMatch(/^2\. cgs_2+ — function beta — src\/beta\.ts:1 — owner\/repo$/u);
        expect(graphLines.slice(5, 29)).toEqual(EffectArray.map(betaLines.slice(0, 24), line => `   ${line}`));
        expect(graphLines[29]).toBe('   … truncated; read src/beta.ts:25');
        expect(graphLines[30]).toMatch(/^3\. cgs_3+ — function gamma — src\/gamma\.ts:1 — owner\/repo$/u);
        expect(graphLines[31]).not.toMatch(/^ {3}/u);

        const sources = projected.structuredContent.graph.sources ?? [];
        expect(EffectArray.map(sources, source => [source.path, source.content, source.truncated])).toEqual([
          ['src/alpha.ts', ALPHA, false],
          ['src/beta.ts', EffectArray.join(betaLines.slice(0, 24), '\n'), true],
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
      memoryEvidence: () =>
        Effect.succeed({
          candidates: [],
          consideredCandidates: 0,
          gaps: [],
          trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
        } as const),
    },
    request,
  );
});

function linesAfter(text: string, heading: string): readonly string[] {
  const lines = EffectString.split('\n')(text);
  return lines.slice(lines.indexOf(heading) + 1);
}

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
