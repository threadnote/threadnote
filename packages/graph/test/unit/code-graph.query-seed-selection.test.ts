import * as NodePath from 'node:path';
import {Array as EffectArray, Effect} from 'effect';
import * as EffectString from 'effect/String';
import {it as effectIt} from '@effect/vitest';
import {describe, expect, it} from 'vitest';
import type {CodeGraphLayout} from '../../src/layout.js';
import {traversalQuery, type CodeGraphTraversalQueryStore} from '../../src/query.js';
import {
  queryFocusPages,
  queryFocusSeedStrength,
  QUERY_FOCUS_SCORE_LIFT,
  repositoryFocusFolder,
} from '../../src/query/caller_focus.js';
import {selectQuerySeeds} from '../../src/query/seed_selection.js';
import type {CodeGraphQueryNode} from '../../src/types.js';

const node = (id: string, path: string, score: number, documentation?: string): CodeGraphQueryNode => ({
  contentHash: EffectString.repeat(64)('a'),
  exported: true,
  id,
  kind: EffectString.endsWith('.md')(path) ? 'heading' : 'function',
  language: EffectString.endsWith('.md')(path) ? 'markdown' : 'typescript',
  name: id,
  path,
  qualifiedName: id,
  score,
  span: {line: 1, column: 1, endLine: 1, endColumn: 2},
  ...(documentation === undefined ? {} : {documentation}),
});
const query = 'lock recovery and vector indexing';
const code = EffectArray.makeBy(4, index => node(`code${index}`, `src/lock${index}.ts`, 0.1 - index / 100));
const seedIds = (candidates: readonly CodeGraphQueryNode[], documentation: readonly CodeGraphQueryNode[]) =>
  EffectArray.map(
    selectQuerySeeds(candidates, query, 3, [[...candidates.slice(0, 3), ...documentation]], 3),
    seed => seed.id,
  );

describe('query seed selection', () => {
  it('gives the last seed to a documentation match that the page cut', () => {
    const prose = node('architecture', 'docs/architecture.md', 0.02, 'Lock recovery keeps the vector-index state.');
    expect(seedIds(code, [prose])).toEqual(['code0', 'code1', 'architecture']);
  });

  it('keeps the score order when a documentation symbol is a seed', () => {
    const readme = node('readme', 'docs/readme.md', 0.5);
    const prose = node('architecture', 'docs/architecture.md', 0.02, 'Lock recovery keeps the vector-index state.');
    expect(seedIds([readme, ...code], [prose])).toEqual(['readme', 'code0', 'code1']);
  });

  it('counts no stop word toward the three-term minimum', () => {
    const weak = node('weak', 'docs/weak.md', 0.02, 'Lock and vector files.');
    expect(seedIds(code, [weak])).toEqual(['code0', 'code1', 'code2']);
  });
});

describe('caller folder in query seed ranking', () => {
  const focus = 'packages/inference';
  const ranked = (page: readonly CodeGraphQueryNode[], seedLimit: number, focusFolder?: string) => {
    const [focused] = queryFocusPages([page], page.length, focusFolder);
    return EffectArray.map(
      selectQuerySeeds(focused.slice(0, seedLimit), 'model', seedLimit, [focused], seedLimit),
      seed => seed.id,
    );
  };

  it('ranks a close match in the caller folder above a match elsewhere', () => {
    const page = [node('outside', 'packages/context/src/model.ts', 0.6), node('inside', `${focus}/src/model.ts`, 0.58)];
    expect(ranked(page, 2)).toEqual(['outside', 'inside']);
    expect(ranked(page, 2, focus)).toEqual(['inside', 'outside']);
  });

  it('keeps a clearly stronger match elsewhere first', () => {
    const page = [
      node('outside', 'packages/context/src/model.ts', 0.6 + QUERY_FOCUS_SCORE_LIFT + 0.01),
      node('inside', `${focus}/src/model.ts`, 0.6),
    ];
    expect(ranked(page, 2, focus)).toEqual(['outside', 'inside']);
  });

  it('admits a folder match from below the seed page and counts only paths under the folder', () => {
    const page = [
      node('first', 'packages/context/a.ts', 0.6),
      node('second', 'packages/inference-other/b.ts', 0.59),
      node('inside', `${focus}/c.ts`, 0.57),
    ];
    expect(ranked(page, 1, focus)).toEqual(['inside']);
    expect(ranked(page.slice(0, 2), 1, focus)).toEqual(['first']);
  });

  it('keeps the documentation reserve on a widened page', () => {
    const prose = node('architecture', 'docs/architecture.md', 0.02, 'Lock recovery keeps the vector-index state.');
    // A page three times the seed limit, then the documentation row that the store appends after it.
    const wide = EffectArray.makeBy(9, index => node(`code${index}`, `src/lock${index}.ts`, 0.1 - index / 100));
    const [focused] = queryFocusPages([[...wide, prose]], wide.length, 'src/none');
    expect(EffectArray.map(selectQuerySeeds(focused.slice(0, 3), query, 3, [focused], 3), seed => seed.id)).toEqual([
      'code0',
      'code1',
      'architecture',
    ]);
  });

  it('reports seed strength without the folder bonus', () => {
    const [[lifted] = []] = queryFocusPages([[node('inside', `${focus}/src/model.ts`, 0.22)]], 1, focus);
    expect(lifted?.score).toBeCloseTo(0.22 + QUERY_FOCUS_SCORE_LIFT);
    expect(queryFocusSeedStrength(lifted === undefined ? [] : [lifted], 'model', focus)).toBeCloseTo(0.22);
  });

  it('derives the caller folder only for a strict subfolder of the repository', () => {
    const path = NodePath.posix;
    expect(repositoryFocusFolder(path, '/repo', '/repo')).toBeUndefined();
    expect(repositoryFocusFolder(path, '/repo', '/repo/packages/inference/')).toBe(focus);
    expect(repositoryFocusFolder(path, '/repo', '/other/packages')).toBeUndefined();
    expect(repositoryFocusFolder(path, '/repo', '/repository/packages')).toBeUndefined();
    expect(repositoryFocusFolder(NodePath.win32, 'C:\\repo', 'C:\\repo\\packages\\inference')).toBe(focus);
  });

  const layout: CodeGraphLayout = {
    checkoutId: 'checkout',
    databaseWriteLockPath: '/home/database-write.lock',
    databasePath: '/home/graph.sqlite',
    lockPath: '/home/graph.lock',
    repositoryRoot: '/repo',
    staleMarkerPath: '/home/stale',
    vectorRoot: '/home/vectors',
    worktreeLockRoot: '/home/worktree-locks',
    worktreeId: 'worktree',
  };
  const searchedPage = EffectArray.makeBy(48, index =>
    node(`n${index}`, index === 30 ? `${focus}/src/model.ts` : `packages/other${index}/model.ts`, 0.6 - index / 1000),
  );
  const run = (focusFolder: string | undefined) =>
    Effect.gen(function* () {
      const searches: (readonly [number, number | undefined])[] = [];
      const store = {
        edgesForNodes: () => Effect.succeed([]),
        findSymbolsByPathAndName: () => Effect.succeed([]),
        searchSymbolsByPaths: () => Effect.succeed([]),
        searchSymbolsMany: (
          _database: string,
          _snapshot: string,
          _queries: readonly string[],
          limit: number,
          docs?: number,
        ) =>
          Effect.sync(() => {
            searches.push([limit, docs]);
            return [searchedPage.slice(0, limit)];
          }),
        symbolsByIds: () => Effect.succeed([]),
        traversalEdgesForNodes: () => Effect.succeed([]),
      } satisfies CodeGraphTraversalQueryStore;
      const result = yield* traversalQuery(
        store,
        layout.databasePath,
        'snapshot',
        'model',
        'both',
        20,
        40,
        1,
        ['resolved'],
        undefined,
        '/home',
        layout,
        false,
        undefined,
        undefined,
        {},
        undefined,
        undefined,
        focusFolder,
      );
      return {ids: EffectArray.map(result.nodes, entry => entry.id), searches};
    });

  effectIt.effect('widens the lexical page only with a caller folder and ranks its match first', () =>
    Effect.gen(function* () {
      const plain = yield* run(undefined);
      expect(plain.searches).toEqual([[12, 12]]);
      expect(plain.ids).toEqual(EffectArray.makeBy(12, index => `n${index}`));
      const focused = yield* run(focus);
      expect(focused.searches).toEqual([[48, 12]]);
      expect(focused.ids).toEqual(['n30', ...EffectArray.makeBy(11, index => `n${index}`)]);
    }),
  );
});
