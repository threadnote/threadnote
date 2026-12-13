import * as NodePath from 'node:path';
import {Array as EffectArray, Effect} from 'effect';
import * as EffectString from 'effect/String';
import {it as effectIt} from '@effect/vitest';
import {describe, expect, it} from 'vitest';
import type {CodeGraphLayout} from '../../src/layout.js';
import {traversalQuery, type CodeGraphTraversalQueryStore} from '../../src/query.js';
import {admitFocusRows, queryFocusPages, repositoryFocusFolder} from '../../src/query/caller_focus.js';
import {querySeedStrength, selectQuerySeeds} from '../../src/query/seed_selection.js';
import type {CodeGraphQueryNode} from '../../src/types.js';

const focus = 'packages/inference';
const node = (id: string, path: string, score: number): CodeGraphQueryNode => ({
  contentHash: EffectString.repeat(64)('a'),
  exported: true,
  id,
  kind: 'function',
  language: 'typescript',
  name: id,
  path,
  qualifiedName: id,
  score,
  span: {line: 1, column: 1, endLine: 1, endColumn: 2},
});
/** The seeds of one ranked store page: its first rows, with caller-folder rows of the whole page admitted. */
const seeds = (page: readonly CodeGraphQueryNode[], seedLimit: number, focusFolder?: string) => {
  const primary = page.slice(0, seedLimit);
  const pages = [focusFolder ? admitFocusRows(primary, page, seedLimit, focusFolder) : primary];
  const selected = selectQuerySeeds((pages[0] ?? []).slice(0, seedLimit), 'model', seedLimit, pages, seedLimit);
  return {ids: EffectArray.map(selected, seed => seed.id), strength: querySeedStrength(selected, 'model')};
};

describe('caller folder in query seed selection', () => {
  it('keeps the store page when no row is in the caller folder', () => {
    // The store ranks implementation rows above a stronger test copy by the path multiplier.
    const page = [
      node('impl0', 'packages/context/src/model.ts', 0.2),
      node('impl1', 'packages/graph/src/model.ts', 0.19),
      node('copy', 'packages/context/test/model.test.ts', 0.67),
      node('impl2', 'packages/store/src/model.ts', 0.18),
    ];
    const focused = seeds(page, 2, focus);
    expect(focused).toEqual(seeds(page, 2));
    expect(focused.ids).toEqual(['impl0', 'impl1']);
  });

  it('admits the strongest caller-folder rows first', () => {
    const top = [node('A', 'packages/context/a.ts', 0.6), node('B', 'packages/context/b.ts', 0.5)];
    const wide = [...top, node('f1', `${focus}/f1.ts`, 0.46), node('f2', `${focus}/f2.ts`, 0.56)];
    expect(EffectArray.map(admitFocusRows(top, wide, 2, focus), row => row.id)).toEqual(['A', 'f2']);
  });

  it('keeps the documentation tail and drops a tail row that it admits', () => {
    const top = [node('A', 'packages/context/a.ts', 0.6), node('B', 'packages/context/b.ts', 0.5)];
    const tail = [node('guide', 'docs/guide.md', 0.1), node('notes', `${focus}/notes.md`, 0.48)];
    const ids = (folder: string) => EffectArray.map(admitFocusRows([...top, ...tail], tail, 2, folder), row => row.id);
    expect(ids('packages/none')).toEqual(['A', 'B', 'guide', 'notes']);
    expect(ids(focus)).toEqual(['A', 'notes', 'guide']);
  });

  effectIt.effect('pairs each wide page with the page of the same query', () =>
    Effect.gen(function* () {
      const pages = [[node('a', 'packages/context/a.ts', 0.5)], [node('b', 'packages/context/b.ts', 0.5)]];
      const wide = [[node('fa', `${focus}/a.ts`, 0.48)], [node('fb', `${focus}/b.ts`, 0.4)]];
      const focused = yield* queryFocusPages(pages, 1, focus, () => Effect.succeed(wide));
      expect(EffectArray.map(focused, page => EffectArray.map(page, row => row.id))).toEqual([['fa'], ['b']]);
    }),
  );

  it('admits a close caller-folder match in place of the weakest row', () => {
    const page = [
      node('first', 'packages/context/a.ts', 0.6),
      node('second', 'packages/context/b.ts', 0.55),
      node('inside', `${focus}/c.ts`, 0.52),
    ];
    expect(seeds(page, 2, focus).ids).toEqual(['first', 'inside']);
  });

  it('keeps a clearly stronger match outside the caller folder', () => {
    const page = [
      node('first', 'packages/context/a.ts', 0.6),
      node('second', 'packages/context/b.ts', 0.58),
      node('inside', `${focus}/c.ts`, 0.5),
    ];
    expect(seeds(page, 2, focus).ids).toEqual(['first', 'second']);
  });

  it('does not count a sibling folder with the same prefix', () => {
    const page = [
      node('first', 'packages/context/a.ts', 0.6),
      node('second', 'packages/context/b.ts', 0.55),
      node('sibling', 'packages/inference-other/c.ts', 0.54),
    ];
    expect(seeds(page, 2, focus).ids).toEqual(['first', 'second']);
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
  const widePage = EffectArray.makeBy(48, index =>
    node(`n${index}`, index === 30 ? `${focus}/src/model.ts` : `packages/other${index}/model.ts`, 0.6 - index / 1000),
  );
  // The search reserves an exact match in its narrow page, so the first rows of the wide page differ from it.
  const primaryPage = [node('exact', 'packages/other/test/model.test.ts', 0.9), ...widePage.slice(0, 11)];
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
            return [limit === 12 ? primaryPage : widePage.slice(0, limit)];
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

  effectIt.effect('keeps the primary search and admits caller-folder rows from one wider search', () =>
    Effect.gen(function* () {
      const plain = yield* run(undefined);
      expect(plain.searches).toEqual([[12, 12]]);
      expect(plain.ids).toEqual(['exact', ...EffectArray.makeBy(11, index => `n${index}`)]);
      const unmatched = yield* run('packages/none');
      expect(unmatched.searches).toEqual([
        [12, 12],
        [48, undefined],
      ]);
      expect(unmatched.ids).toEqual(plain.ids);
      const focused = yield* run(focus);
      expect(focused.ids).toEqual(['exact', ...EffectArray.makeBy(10, index => `n${index}`), 'n30']);
    }),
  );
});
