import {Array as EffectArray, Effect, Order} from 'effect';
import * as EffectString from 'effect/String';
import type {CodeGraphStoreShape} from '../store.js';
import {isTestSourcePath} from '../test_source_path.js';

const SHOWN_LIMIT = 3;
/** Import steps from a changed file to a test: 1 imports the file itself. */
const DEPTH_LIMIT = 3;
const FRONTIER_LIMIT = 32;
const EDGE_LIMIT = 2_000;
const UNRESOLVED_LIMIT = 2_000;

export interface IndirectTests {
  readonly total: number;
  readonly omitted: number;
  /** Import steps between the tests and a changed file. */
  readonly distance: number;
  readonly label: 'indirect';
  /** `via` is the file that the test imports, which imports the changed file or is the changed file. */
  readonly files: readonly {readonly path: string; readonly via: string}[];
}

const withoutExtension = (path: string) => EffectString.replace(/(?:\.d)?\.[^./]+$/u, '')(path);
const withoutIndex = (path: string) => EffectString.replace(/\/index$/u, '')(withoutExtension(path));

/** `/css`, `/plugins/css` and so on: what follows the last dot of a relative specifier that names the path. */
const pathSuffixes = (path: string) => {
  const segments = EffectString.split('/')(path);
  return EffectArray.map(segments, (_, index) => `/${EffectArray.join(segments.slice(index), '/')}`);
};

/** The repository path without extension that a relative specifier names, or undefined when it leaves the repository. */
function resolveSpecifier(from: string, specifier: string): string | undefined {
  const segments = EffectArray.dropRight(EffectString.split('/')(from), 1);
  for (const segment of EffectString.split('/')(specifier)) {
    if (segment === '' || segment === '.') continue;
    if (segment !== '..') segments.push(segment);
    else if (segments.pop() === undefined) return undefined;
  }
  return EffectArray.join(segments, '/');
}

/**
 * The nearest test sources that reach a changed file through imports, at the first distance that has any. Files in
 * `preferred` come first, so a test of a file that uses the changed contract ranks before another importer's test. A
 * relative import that the graph left unresolved, for example across a nested package manifest, is resolved here from
 * its specifier when that has no extension.
 */
export const readNearestImportingTests = Effect.fn('codeGraph.importTests.read')(function* (input: {
  readonly databasePath: string;
  readonly paths: readonly string[];
  readonly preferred: readonly string[];
  readonly snapshotId: string;
  readonly store: Pick<CodeGraphStoreShape, 'edgesForNodes' | 'findSymbolsByPathAndName' | 'unresolvedImporters'>;
}) {
  const rank = new Map(EffectArray.map(input.preferred, (path, index) => [path, index] as const));
  const byPreference = Order.mapInput(
    Order.Tuple([Order.Number, Order.String]),
    (path: string) => [rank.get(path) ?? input.preferred.length, path] as const,
  );
  const visited = new Set(input.paths);
  let frontier: readonly string[] = EffectArray.take(input.paths, FRONTIER_LIMIT);
  for (let distance = 1; distance <= DEPTH_LIMIT && frontier.length > 0; distance += 1) {
    const modules = EffectArray.flatten(
      yield* Effect.forEach(frontier, path =>
        Effect.map(
          input.store.findSymbolsByPathAndName(input.databasePath, input.snapshotId, path, path),
          EffectArray.filter(symbol => symbol.kind === 'module'),
        ),
      ),
    );
    const modulePaths = new Map(EffectArray.map(modules, symbol => [symbol.id, symbol.path] as const));
    const edges =
      modules.length === 0
        ? []
        : yield* input.store.edgesForNodes(
            input.databasePath,
            input.snapshotId,
            [...modulePaths.keys()],
            'incoming',
            EDGE_LIMIT,
            ['declared', 'resolved'],
            ['imports', 'reexports'],
          );
    const bySpecifier = new Map(
      EffectArray.flatMap([...frontier], path => [
        [withoutExtension(path), path] as const,
        [withoutIndex(path), path] as const,
      ]),
    );
    const unresolved = yield* input.store.unresolvedImporters(
      input.databasePath,
      input.snapshotId,
      EffectArray.flatMap([...bySpecifier.keys()], pathSuffixes),
      UNRESOLVED_LIMIT,
    );
    const importers = new Map<string, string>();
    const add = (path: string, via: string | undefined) => {
      if (via === undefined || visited.has(path)) return;
      const known = importers.get(path);
      if (known === undefined || byPreference(via, known) < 0) importers.set(path, via);
    };
    for (const edge of edges) if (edge.targetId !== undefined) add(edge.evidencePath, modulePaths.get(edge.targetId));
    for (const {path, specifier} of unresolved) {
      if (!EffectString.startsWith('.')(specifier)) continue;
      const resolved = resolveSpecifier(path, specifier);
      if (resolved !== undefined) add(path, bySpecifier.get(resolved));
    }
    const tests = EffectArray.sort(
      EffectArray.filter(
        EffectArray.map([...importers], ([path, via]) => ({path, via})),
        entry => isTestSourcePath(entry.path),
      ),
      Order.combine(
        Order.mapInput(byPreference, (entry: {readonly path: string; readonly via: string}) => entry.via),
        Order.mapInput(Order.String, (entry: {readonly path: string; readonly via: string}) => entry.path),
      ),
    );
    if (tests.length > 0) {
      const files = EffectArray.take(tests, SHOWN_LIMIT);
      return {
        total: tests.length,
        omitted: tests.length - files.length,
        distance,
        label: 'indirect',
        files,
      } satisfies IndirectTests;
    }
    for (const path of importers.keys()) visited.add(path);
    frontier = EffectArray.take(EffectArray.sort([...importers.keys()], byPreference), FRONTIER_LIMIT);
  }
  return undefined;
});
