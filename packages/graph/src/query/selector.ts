import {Array as EffectArray} from 'effect';
import {Effect} from 'effect';
import {type CodeGraphStoreShape} from '../store.js';
import {type CodeGraphQueryNode} from '../types.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export interface CodeGraphEndpointSelector {
  readonly original: string;
  readonly path?: string;
  readonly symbol: string;
}

/** Symbols that one endpoint search returns at most. */
export const CODE_GRAPH_ENDPOINT_MATCH_LIMIT = 20;

export function codeGraphEndpointMatches(
  store: Pick<CodeGraphStoreShape, 'findSymbolsByPathAndName' | 'searchSymbols' | 'symbolsByIds'>,
  databasePath: string,
  snapshotId: string,
  selector: CodeGraphEndpointSelector,
): Effect.Effect<readonly CodeGraphQueryNode[], unknown> {
  if (!selector.path && isStableCodeGraphNodeId(selector.symbol)) {
    return store
      .symbolsByIds(databasePath, snapshotId, [selector.symbol])
      .pipe(Effect.map(symbols => EffectArray.map(symbols, symbol => ({...symbol, score: 1}))));
  }
  return selector.path
    ? store.findSymbolsByPathAndName(databasePath, snapshotId, selector.path, selector.symbol)
    : store.searchSymbols(databasePath, snapshotId, selector.symbol, CODE_GRAPH_ENDPOINT_MATCH_LIMIT);
}

/** Prefer exact name, qualified-name or path matches; fuzzy search only supplies candidates. */
export function exactFirstCodeGraphEndpointMatches(
  store: Pick<CodeGraphStoreShape, 'findSymbolsByPathAndName' | 'searchSymbols' | 'symbolsByIds'>,
  databasePath: string,
  snapshotId: string,
  selector: CodeGraphEndpointSelector,
): Effect.Effect<readonly CodeGraphQueryNode[], unknown> {
  return Effect.gen(function* () {
    const exactMatches =
      selector.path === undefined && !isStableCodeGraphNodeId(selector.symbol)
        ? yield* store.searchSymbols(
            databasePath,
            snapshotId,
            selector.symbol,
            CODE_GRAPH_ENDPOINT_MATCH_LIMIT,
            'exact-preview',
          )
        : [];
    return exactMatches.length > 0
      ? exactMatches
      : yield* codeGraphEndpointMatches(store, databasePath, snapshotId, selector);
  });
}

/** A neighbors query that is a repository-qualified cgr_ handle selects that node, like a node ID. */
export function neighborSeedNodeId(nodeId: string | undefined, query: string | undefined): string | undefined {
  const trimmedNodeId = nodeId === undefined ? '' : EffectString.trim(nodeId);
  const trimmedQuery = query === undefined ? '' : EffectString.trim(query);
  return trimmedNodeId === '' && EffectString.startsWith('cgr_')(trimmedQuery) ? trimmedQuery : nodeId;
}

export function isStableCodeGraphNodeId(value: string): boolean {
  return /^cgs_[a-f0-9]{32,64}$/u.test(value);
}

export function parseCodeGraphEndpointSelector(value: string): CodeGraphEndpointSelector {
  const separator = Effect2.pipe(
    value,
    EffectString.lastIndexOf('#'),
    Effect2.Option.getOrElse(() => -1),
  );
  if (separator <= 0 || separator >= value.length - 1) {
    return {original: value, symbol: value};
  }
  return {
    original: value,
    path: Effect2.pipe(
      value,
      EffectString.slice(0, separator),
      EffectString.replaceAll('\\', '/'),
      EffectString.replace(/^\.\/+/, ''),
    ),
    symbol: Effect2.pipe(value, EffectString.slice(separator + 1)),
  };
}

/** A changed path may name lines as `path#L5,70`: the change is then inside the callable around one of them. */
export function parseCodeGraphSeedPath(value: string): {readonly lines: readonly number[]; readonly path: string} {
  const match = /^(.+)#L([1-9]\d{0,8}(?:,[1-9]\d{0,8})*)$/u.exec(value);
  return match === null
    ? {lines: [], path: value}
    : {lines: EffectArray.map(EffectString.split(',')(match[2]), Number), path: match[1]};
}

/** The store returns at most this many symbols of one path. */
const LOCATED_SEED_SYMBOL_LIMIT = 500;
const CALLABLE_SEED_KINDS = new Set(['constructor', 'function', 'method', 'variable']);

/**
 * The smallest callable of one file around the first of the lines that is inside one, so an import, a type member or a
 * comment is passed over. A one-line variable only reads a value, so it has no callers and does not count.
 */
export function codeGraphCallableAtLines<Symbol extends Pick<CodeGraphQueryNode, 'kind' | 'span'>>(
  symbols: readonly Symbol[],
  lines: readonly number[],
): readonly Symbol[] {
  const callables = EffectArray.filter(
    symbols,
    ({kind, span}) => CALLABLE_SEED_KINDS.has(kind) && (kind !== 'variable' || span.endLine > span.line),
  ).sort((left, right) => left.span.endLine - left.span.line - (right.span.endLine - right.span.line));
  return EffectArray.flatMap(lines, line =>
    EffectArray.filter(callables, ({span}) => span.line <= line && span.endLine >= line).slice(0, 1),
  ).slice(0, 1);
}

/** Symbols of each changed path. A path with lines gives only the callable at those lines. */
export const searchCodeGraphSeedPaths = Effect.fn('codeGraph.searchSeedPaths')(function* (
  store: Pick<CodeGraphStoreShape, 'searchSymbolsByPaths'>,
  databasePath: string,
  snapshotId: string,
  seedPaths: readonly string[],
  limitPerPath: number,
) {
  const seeds = EffectArray.map(seedPaths, parseCodeGraphSeedPath);
  const groups = yield* store.searchSymbolsByPaths(
    databasePath,
    snapshotId,
    EffectArray.map(seeds, seed => seed.path),
    EffectArray.some(seeds, seed => seed.lines.length > 0) ? LOCATED_SEED_SYMBOL_LIMIT : limitPerPath,
  );
  return EffectArray.map(groups, (group, index) => {
    const lines = seeds[index]?.lines ?? [];
    return lines.length === 0 ? group : codeGraphCallableAtLines(group, lines);
  });
});

export function exactCodeGraphImpactSelectorMatches(
  selector: CodeGraphEndpointSelector,
  matches: readonly CodeGraphQueryNode[],
): readonly CodeGraphQueryNode[] {
  if (!selector.path && isStableCodeGraphNodeId(selector.symbol)) return matches;
  const normalizedSymbol = Effect2.pipe(selector.symbol, EffectString.toLocaleLowerCase('en-US'));
  const normalizedPath = Effect2.pipe(
    selector.path ?? selector.symbol,
    EffectString.replaceAll('\\', '/'),
    EffectString.replace(/^\.\/+/, ''),
    EffectString.toLocaleLowerCase('en-US'),
  );
  return EffectArray.filter(matches, node => {
    const nodePath = Effect2.pipe(
      node.path,
      EffectString.replaceAll('\\', '/'),
      EffectString.toLocaleLowerCase('en-US'),
    );
    if (selector.path && nodePath !== normalizedPath) return false;
    return (
      Effect2.pipe(node.name, EffectString.toLocaleLowerCase('en-US')) === normalizedSymbol ||
      Effect2.pipe(node.qualifiedName, EffectString.toLocaleLowerCase('en-US')) === normalizedSymbol ||
      (!selector.path && nodePath === normalizedPath)
    );
  });
}

export function selectCodeGraphEndpoint(
  matches: readonly CodeGraphQueryNode[],
  selector: CodeGraphEndpointSelector,
): {readonly node?: CodeGraphQueryNode; readonly warnings: readonly string[]} {
  const normalizedSymbol = Effect2.pipe(selector.symbol, EffectString.toLocaleLowerCase('en-US'));
  const candidates = EffectArray.filter(matches, node => {
    if (selector.path && Effect2.pipe(node.path, EffectString.replaceAll('\\', '/')) !== selector.path) return false;
    return (
      Effect2.pipe(node.name, EffectString.toLocaleLowerCase('en-US')) === normalizedSymbol ||
      Effect2.pipe(node.qualifiedName, EffectString.toLocaleLowerCase('en-US')) === normalizedSymbol
    );
  });
  if (candidates.length === 1) return {node: candidates[0], warnings: []};
  if (candidates.length === 0 && matches.length === 1 && !selector.path) {
    return {node: matches[0], warnings: []};
  }
  const visible = EffectArray.join(
    EffectArray.map(
      (candidates.length > 0 ? candidates : matches).slice(0, 5),
      node => `${node.path}#${node.qualifiedName}`,
    ),
    ', ',
  );
  return {
    warnings: [
      visible.length > 0
        ? `Path endpoint "${selector.original}" is ambiguous; use path#symbol. Candidates: ${visible}.`
        : `Path endpoint "${selector.original}" was not found.`,
    ],
  };
}
