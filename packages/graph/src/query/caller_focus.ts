import {Array as EffectArray, Effect, FileSystem, Option, Path} from 'effect';
import * as EffectString from 'effect/String';
import {codeGraphSymbolPathClass} from '../store/query/core.js';
import type {CodeGraphQueryNode} from '../types.js';

/** A caller-folder row competes with this multiple of its score. Only for ranking; no node score changes. */
const QUERY_FOCUS_LIFT = 1.1;
/** With a caller folder, the lexical page is this many times the seed page, so folder rows below it can compete. */
const QUERY_FOCUS_CANDIDATE_FACTOR = 4;

/**
 * The repository-relative folder of the caller, with forward slashes. Both paths must be canonical. A caller at the
 * repository root or outside the repository has no folder.
 */
export function repositoryFocusFolder(
  path: Pick<Path.Path, 'isAbsolute' | 'relative' | 'sep'>,
  repoRoot: string,
  cwd: string,
): string | undefined {
  const relative = path.relative(repoRoot, cwd);
  if (
    relative === '' ||
    relative === '..' ||
    EffectString.startsWith(`..${path.sep}`)(relative) ||
    path.isAbsolute(relative)
  )
    return undefined;
  return EffectArray.join(EffectString.split(path.sep)(relative), '/');
}

/** The caller's folder for an ordinary graph query; other operations and an unresolved cwd get none. */
export const queryFocusFolder = Effect.fn('codeGraph.queryFocusFolder')(function* (
  options: {readonly cwd: string; readonly operation: string},
  repoRoot: string,
) {
  if (options.operation !== 'query') return undefined;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const canonical = yield* fs.realPath(path.resolve(options.cwd)).pipe(Effect.option);
  return Option.isNone(canonical) ? undefined : repositoryFocusFolder(path, repoRoot, canonical.value);
});

/** The lexical page size of an ordinary query: wider with a caller folder. */
export const queryFocusLimit = (perSeedLimit: number, focus: string | undefined): number =>
  focus ? Math.min(500, perSeedLimit * QUERY_FOCUS_CANDIDATE_FACTOR) : perSeedLimit;

/**
 * Narrows each widened page back to the page that the search without a folder gives. The first `seedRows` rows keep
 * their store order. A caller-folder row from the widened page replaces the weakest non-folder row of them when its
 * lifted score is higher. The documentation rows between `seedRows` and twice that follow, as the documentation reserve
 * of the search appends them. Without a folder or `seedRows`, the pages do not change.
 */
export function queryFocusPages(
  pages: readonly (readonly CodeGraphQueryNode[])[],
  seedRows: number | undefined,
  focus: string | undefined,
): readonly (readonly CodeGraphQueryNode[])[] {
  if (!focus || seedRows === undefined) return pages;
  const inFocus = (node: CodeGraphQueryNode) => EffectString.startsWith(`${focus}/`)(node.path);
  return EffectArray.map(pages, page => {
    const top = page.slice(0, seedRows);
    for (const candidate of page.slice(seedRows, queryFocusLimit(seedRows, focus))) {
      if (!inFocus(candidate)) continue;
      // The weakest non-folder row; on a tie, the later one in store order.
      const weakest = EffectArray.reduce(top, -1, (found, node, index) =>
        !inFocus(node) && (found < 0 || node.score <= (top[found]?.score ?? 0)) ? index : found,
      );
      const displaced = top[weakest];
      if (displaced !== undefined && candidate.score * QUERY_FOCUS_LIFT > displaced.score) top[weakest] = candidate;
    }
    const kept = new Set(EffectArray.map(top, node => node.id));
    const documentation = EffectArray.filter(
      page.slice(seedRows, seedRows * 2),
      node => !kept.has(node.id) && codeGraphSymbolPathClass(node.path) === 'documentation',
    );
    return [...top, ...documentation];
  });
}
