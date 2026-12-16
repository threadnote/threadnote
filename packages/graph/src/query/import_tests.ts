import {Array as EffectArray, Effect, Order} from 'effect';
import type {CodeGraphStoreShape} from '../store.js';
import {isTestSourcePath} from '../test_source_path.js';

const SHOWN_LIMIT = 3;
/** Import steps from a changed file to a test: 1 imports the file itself. */
const DEPTH_LIMIT = 3;
const FRONTIER_LIMIT = 32;
const EDGE_LIMIT = 2_000;
/** Symbols read per file to find its module, which the store returns among the exported ones. */
const MODULE_SYMBOL_LIMIT = 500;

export interface IndirectTests {
  readonly total: number;
  readonly omitted: number;
  readonly label: 'indirect';
  /** `via` is the file that the test imports, which imports the changed file or is the changed file. */
  readonly files: readonly {readonly path: string; readonly via: string}[];
}

type ImportTestStore = Pick<CodeGraphStoreShape, 'edgesForNodes' | 'searchSymbolsByPaths'>;

/**
 * The nearest test sources that reach a changed file through imports, at the first distance that has any. Files in
 * `preferred` come first, so a test of a file that uses the changed contract ranks before another importer's test. A
 * test that the diff changes or deletes is left out, because the graph can describe older imports of it.
 */
export const readNearestImportingTests = Effect.fn('codeGraph.importTests.read')(function* (input: {
  readonly databasePath: string;
  readonly paths: readonly string[];
  readonly changedPaths: ReadonlySet<string>;
  readonly preferred: readonly string[];
  readonly snapshotId: string;
  readonly store: ImportTestStore;
}) {
  const rank = new Map(EffectArray.map(input.preferred, (path, index) => [path, index] as const));
  const byPreference = Order.mapInput(
    Order.Tuple([Order.Number, Order.String]),
    (path: string) => [rank.get(path) ?? input.preferred.length, path] as const,
  );
  const visited = new Set(input.paths);
  let frontier: readonly string[] = EffectArray.take(input.paths, FRONTIER_LIMIT);
  for (let distance = 1; distance <= DEPTH_LIMIT && frontier.length > 0; distance += 1) {
    const symbols = yield* input.store.searchSymbolsByPaths(
      input.databasePath,
      input.snapshotId,
      frontier,
      MODULE_SYMBOL_LIMIT,
    );
    const modules = EffectArray.filter(EffectArray.flatten(symbols), symbol => symbol.kind === 'module');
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
    const importers = new Map<string, string>();
    const add = (path: string, via: string | undefined) => {
      if (via === undefined || visited.has(path)) return;
      const known = importers.get(path);
      if (known === undefined || byPreference(via, known) < 0) importers.set(path, via);
    };
    for (const edge of edges) if (edge.targetId !== undefined) add(edge.evidencePath, modulePaths.get(edge.targetId));
    const tests = EffectArray.sort(
      EffectArray.filter(
        EffectArray.map([...importers], ([path, via]) => ({path, via})),
        entry => isTestSourcePath(entry.path) && !input.changedPaths.has(entry.path),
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
        label: 'indirect',
        files,
      } satisfies IndirectTests;
    }
    for (const path of importers.keys()) visited.add(path);
    const sources = EffectArray.filter([...importers.keys()], path => !isTestSourcePath(path));
    frontier = EffectArray.take(EffectArray.sort(sources, byPreference), FRONTIER_LIMIT);
  }
  return undefined;
});
