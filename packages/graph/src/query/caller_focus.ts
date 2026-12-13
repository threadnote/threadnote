import {Array as EffectArray, Effect, FileSystem, Option, Path} from 'effect';
import * as EffectString from 'effect/String';
import type {CodeGraphQueryNode} from '../types.js';

/** A caller-folder row competes with this multiple of its score. Only for ranking; no node score changes. */
const QUERY_FOCUS_LIFT = 1.1;
/** The caller-folder candidates come from a search this many times the seed page. */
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

/**
 * One primary page with caller-folder rows admitted. The primary page is the search without a folder; `wide` is a wider
 * search for the same query. Its caller-folder rows that are not in the first `seedRows` rows replace the weakest
 * non-folder row of them, when the lifted score is higher. The other rows keep their store order, and the
 * documentation rows after `seedRows` stay.
 */
export function admitFocusRows(
  page: readonly CodeGraphQueryNode[],
  wide: readonly CodeGraphQueryNode[],
  seedRows: number,
  focus: string,
): readonly CodeGraphQueryNode[] {
  const inFocus = (node: CodeGraphQueryNode) => EffectString.startsWith(`${focus}/`)(node.path);
  const top = page.slice(0, seedRows);
  const primary = new Set(EffectArray.map(top, node => node.id));
  for (const candidate of wide) {
    if (!inFocus(candidate) || primary.has(candidate.id)) continue;
    // The weakest non-folder row; on a tie, the later one in store order.
    const weakest = EffectArray.reduce(top, -1, (found, node, index) =>
      !inFocus(node) && (found < 0 || node.score <= (top[found]?.score ?? 0)) ? index : found,
    );
    const displaced = top[weakest];
    if (displaced !== undefined && candidate.score * QUERY_FOCUS_LIFT > displaced.score) top[weakest] = candidate;
  }
  const kept = new Set(EffectArray.map(top, node => node.id));
  return [...top, ...EffectArray.filter(page.slice(seedRows), node => !kept.has(node.id))];
}

/**
 * The lexical pages of an ordinary query with caller-folder rows admitted (see `admitFocusRows`). `search` runs the
 * same queries with a page of `QUERY_FOCUS_CANDIDATE_FACTOR` times `seedRows`. Without a folder or `seedRows`, there is
 * no extra search and the pages do not change.
 */
export const queryFocusPages = <E, R>(
  pages: readonly (readonly CodeGraphQueryNode[])[],
  seedRows: number | undefined,
  focus: string | undefined,
  search: (limit: number) => Effect.Effect<readonly (readonly CodeGraphQueryNode[])[], E, R>,
): Effect.Effect<readonly (readonly CodeGraphQueryNode[])[], E, R> =>
  !focus || seedRows === undefined
    ? Effect.succeed(pages)
    : Effect.map(search(Math.min(500, seedRows * QUERY_FOCUS_CANDIDATE_FACTOR)), wide =>
        EffectArray.map(pages, (page, index) => admitFocusRows(page, wide[index] ?? [], seedRows, focus)),
      );
