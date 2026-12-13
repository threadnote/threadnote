import {Array as EffectArray, Effect, FileSystem, Option, Path} from 'effect';
import * as EffectString from 'effect/String';
import {compareCodeUnits} from '../ordering.js';
import {querySeedStrength} from './seed_selection.js';
import type {CodeGraphQueryNode} from '../types.js';

/**
 * The bonus for a query candidate under the caller's folder. Close term scores differ by a few hundredths, so the bonus
 * breaks close ties in favor of the caller's folder, and a match that is better by more than the bonus stays first.
 */
export const QUERY_FOCUS_SCORE_LIFT = 0.05;
/** With a caller folder, the lexical page is this many times the seed page, so folder matches below it can compete. */
export const QUERY_FOCUS_CANDIDATE_FACTOR = 4;

/**
 * The repository-relative folder of the caller, with forward slashes and no trailing slash. Both paths must be
 * canonical (real) paths. A caller at the repository root or outside the repository has no folder.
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
  return EffectArray.join(
    EffectArray.filter(EffectString.split(path.sep)(relative), part => part.length > 0),
    '/',
  );
}

/**
 * The caller's repository-relative folder for an ordinary graph query; other operations get none. `repoRoot` is the
 * canonical repository root. A cwd that does not resolve gives no folder.
 */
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

/** The lexical page size of an ordinary query: wider with a caller folder, unchanged without one. */
export const queryFocusLimit = (perSeedLimit: number, focus: string | undefined): number =>
  focus ? Math.min(500, perSeedLimit * QUERY_FOCUS_CANDIDATE_FACTOR) : perSeedLimit;

/**
 * The seed strength (see `querySeedStrength`) without the caller-folder bonus: the bonus ranks, it does not prove a
 * strong match. A seed whose semantic score was higher than its lifted lexical score can come out lower by at most the
 * bonus, so the signal errs toward weak.
 */
export function queryFocusSeedStrength(
  seeds: readonly Pick<CodeGraphQueryNode, 'name' | 'path' | 'score'>[],
  query: string,
  focus: string | undefined,
): number {
  if (!focus) return querySeedStrength(seeds, query);
  const prefix = `${focus}/`;
  return querySeedStrength(
    EffectArray.map(seeds, seed =>
      EffectString.startsWith(prefix)(seed.path)
        ? {...seed, score: Math.max(0, seed.score - QUERY_FOCUS_SCORE_LIFT)}
        : seed,
    ),
    query,
  );
}

const byScore = (left: CodeGraphQueryNode, right: CodeGraphQueryNode) =>
  right.score - left.score || compareCodeUnits(left.id, right.id);

/**
 * The lexical pages with the caller-folder bonus. Candidates under `focus` get `QUERY_FOCUS_SCORE_LIFT`, capped at 1,
 * and the first `ordinaryRows` rows of each page are sorted again by score. The documentation rows that the search
 * appends after them keep their place, so the documentation reserve of `selectQuerySeeds` still works. Without a focus
 * the pages do not change.
 */
export function queryFocusPages(
  pages: readonly (readonly CodeGraphQueryNode[])[],
  ordinaryRows: number,
  focus: string | undefined,
): readonly (readonly CodeGraphQueryNode[])[] {
  if (!focus) return pages;
  const prefix = `${focus}/`;
  return EffectArray.map(pages, page => {
    const lifted = EffectArray.map(page, node =>
      EffectString.startsWith(prefix)(node.path)
        ? {...node, score: Math.min(1, node.score + QUERY_FOCUS_SCORE_LIFT)}
        : node,
    );
    return [...lifted.slice(0, ordinaryRows).sort(byScore), ...lifted.slice(ordinaryRows)];
  });
}
