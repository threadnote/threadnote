import {Array as EffectArray, Effect} from 'effect';
import * as EffectString from 'effect/String';
import {moduleCandidates, relativeModuleBase} from '../relative_modules.js';
import type {CodeGraphStoreShape} from '../store.js';
import {isTypeScriptSource} from '../typescript_runtime.js';

const ROW_LIMIT = 20_000;
const SOURCE_EXTENSION = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
// Resolution ignores the case of a runtime extension, but the name index does not.
const RUNTIME_EXTENSIONS = ['.js', '.jsx', '.mjs', '.cjs', '.JS', '.JSX', '.MJS', '.CJS'];

interface RelativeImportersInput {
  /** Added files: a relative import that had another target, or none, can now name one of them. */
  readonly addedPaths: readonly string[];
  readonly closurePaths: readonly string[];
  readonly databasePath: string;
  readonly deletedPaths: readonly string[];
  readonly maximumFiles: number;
  /** The ready snapshot that the incremental index starts from. */
  readonly snapshotId: string;
  readonly store: Pick<CodeGraphStoreShape, 'moduleImporters' | 'unresolvedImporters'>;
}

/**
 * Files outside a declared project closure that can use its declarations, because a relative import needs no declared
 * dependency. A file that only imports adds the files that reexport it; a file that reexports also adds its importers.
 * `overflow` gives the observed count when a limit is reached.
 */
export const readRelativeImporters = Effect.fn('codeGraph.readRelativeImporters')(function* (
  input: RelativeImportersInput,
) {
  const modules = EffectArray.filter([...input.closurePaths, ...input.deletedPaths], isTypeScriptSource);
  if (modules.length === 0) return {mode: 'complete', paths: []} as const;
  const closure = new Set([...input.closurePaths, ...input.deletedPaths]);
  const added = EffectArray.filter(input.addedPaths, isTypeScriptSource);
  const bases = [...new Set(EffectArray.flatMap(added, moduleBases))];
  const retargeted = yield* readUnresolvedImporters(input, new Set(added), bases);
  if (retargeted.mode !== 'complete') return retargeted;

  const importers = new Set(EffectArray.filter(retargeted.paths, path => !closure.has(path)));
  // Every importer of a propagating file is affected; of the other affected files, only the reexporting ones.
  const propagating = new Set([...modules, ...EffectArray.flatMap(bases, moduleCandidates), ...importers]);
  let frontier = [...propagating];
  while (frontier.length > 0) {
    if (importers.size > 0 && importers.size + closure.size > input.maximumFiles)
      return {mode: 'overflow', observed: importers.size + closure.size} as const;
    const next = new Set<string>();
    for (const propagates of [true, false]) {
      const targets = EffectArray.filter(frontier, path => propagating.has(path) === propagates);
      if (targets.length === 0) continue;
      const rows = yield* input.store.moduleImporters(
        input.databasePath,
        input.snapshotId,
        targets,
        [...closure, ...EffectArray.filter([...importers], path => propagating.has(path))],
        propagates ? ['imports', 'reexports'] : ['reexports'],
        ROW_LIMIT + 1,
      );
      if (rows.length > ROW_LIMIT) return {mode: 'overflow', observed: rows.length} as const;
      for (const {path, relation} of rows) {
        if (relation === 'reexports') propagating.add(path);
        else if (importers.has(path)) continue;
        importers.add(path);
        next.add(path);
      }
    }
    frontier = [...next];
  }
  return {mode: 'complete', paths: [...importers]} as const;
});

/** Importers whose unresolved relative specifier can name an added file. */
const readUnresolvedImporters = Effect.fn('codeGraph.readUnresolvedRelativeImporters')(function* (
  input: RelativeImportersInput,
  added: ReadonlySet<string>,
  bases: readonly string[],
) {
  const names = [...new Set(EffectArray.flatMap(bases, specifierSimpleNames))];
  const rows = yield* input.store.unresolvedImporters(input.databasePath, input.snapshotId, names, ROW_LIMIT + 1);
  if (rows === 'index-pending') return {mode: 'unavailable'} as const;
  if (rows.length > ROW_LIMIT) return {mode: 'overflow', observed: rows.length} as const;
  return {
    mode: 'complete',
    paths: EffectArray.flatMap(rows, ({path, specifier}) => {
      const base = relativeModuleBase(path, specifier);
      return base !== undefined && EffectArray.some(moduleCandidates(base), candidate => added.has(candidate))
        ? [path]
        : [];
    }),
  } as const;
});

/** The module paths whose candidates include a file: `a/b.ts` gives `a/b`, `a/b.ts`, `a/b.js` and so on. */
function moduleBases(path: string): readonly string[] {
  const stem = EffectString.replace(SOURCE_EXTENSION, '')(path);
  const directory = EffectString.replace(/\/index$/u, '')(stem);
  return EffectArray.filter(
    [path, stem, directory, ...EffectArray.map(RUNTIME_EXTENSIONS, extension => `${stem}${extension}`)],
    base => moduleCandidates(base).includes(path),
  );
}

/**
 * What the simple-name index keeps of a relative specifier for a module path: the text after its last `.`, `:` or `#`.
 * `../late` gives `/late`, `../late.js` gives `js`, and `..` gives an empty name.
 * A doubled slash is kept, so the names include the one that can follow the leading dots.
 */
function specifierSimpleNames(base: string): readonly string[] {
  const tail = EffectString.replace(/^.*[.:#]/su, '')(base);
  const segments = EffectString.split('/')(tail);
  const suffixes = EffectArray.map(segments, (_, index) => `/${EffectArray.join(segments.slice(index), '/')}`);
  const names = tail === base ? suffixes : [tail, ...suffixes.slice(1)];
  return ['', '/', ...EffectArray.flatMap(names, name => [name, `${name}/`, `/${name}`])];
}
