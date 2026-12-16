import {Array as EffectArray, Effect, FileSystem, Option, Path} from 'effect';
import {extractFileFacts} from '../extractor.js';
import {readBoundedContainedStableRegularFile} from '../inventory/contained_file.js';
import {CodeGraphLanguagePackRegistry} from '../languages/registry.js';
import {isTypeScriptSource} from '../typescript_runtime.js';
import type {CodeGraphInventoryFile, CodeGraphSymbol} from '../types.js';

/** Changed files read from the worktree in one request, and the bytes of one file and of all of them. */
const CURRENT_FILE_LIMIT = 64;
const CURRENT_FILE_BYTES_LIMIT = 1_048_576;
const CURRENT_TOTAL_BYTES_LIMIT = 4 * 1_048_576;

export interface CurrentDeclarations {
  readonly content: string;
  /** Declarations of the current content; absent when the index already describes it or it could not be parsed. */
  readonly symbols?: readonly CodeGraphSymbol[];
}

/**
 * Read changed files from the worktree and, for files that differ from the index, extract their declarations in this
 * process with the extractor that the index uses. It writes nothing and starts no index run. A file that is missing,
 * past a bound or that the extractor refuses has no symbols in the result.
 */
export const readCurrentDeclarations = Effect.fn('codeGraph.changedDeclarations.read')(function* (input: {
  readonly files: readonly CodeGraphInventoryFile[];
  readonly repoRoot: string;
  /** Paths whose current content equals the indexed content. */
  readonly unchangedSinceIndex: ReadonlySet<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const registry = yield* CodeGraphLanguagePackRegistry;
  const result = new Map<string, CurrentDeclarations>();
  let bytesRead = 0;
  for (const file of EffectArray.take(input.files, CURRENT_FILE_LIMIT)) {
    const bytes = yield* readBoundedContainedStableRegularFile(
      fs,
      path,
      input.repoRoot,
      file.path,
      Math.min(CURRENT_FILE_BYTES_LIMIT, CURRENT_TOTAL_BYTES_LIMIT - bytesRead),
    ).pipe(Effect.option);
    if (Option.isNone(bytes)) continue;
    bytesRead += bytes.value.byteLength;
    const content = new TextDecoder().decode(bytes.value);
    if (input.unchangedSinceIndex.has(file.path)) {
      result.set(file.path, {content});
      continue;
    }
    const current = {...file, bytes: bytes.value, content, size: bytes.value.byteLength, source: 'worktree' as const};
    // The extractors are synchronous; yielding between files lets the request deadline interrupt the read.
    yield* Effect.yieldNow;
    // The native TypeScript extractor needs a session that only the index workers own; the bundled one does not.
    const facts = isTypeScriptSource(file.path)
      ? yield* Effect.try(() => extractFileFacts(current)).pipe(Effect.option)
      : yield* registry.extractRawFile(current).pipe(Effect.option);
    result.set(file.path, {content, ...(Option.isNone(facts) ? {} : {symbols: facts.value.symbols})});
  }
  return result;
});

const declarationKey = (symbol: Pick<CodeGraphSymbol, 'kind' | 'qualifiedName'>) =>
  `${symbol.kind}\0${symbol.qualifiedName}`;

/**
 * Current declarations of a file with the ids of their indexed counterparts, and the indexed declarations that the
 * current file no longer has. Kind and qualified name identify a declaration; repeated ones pair up in order.
 */
export function matchIndexedDeclarations<Indexed extends CodeGraphSymbol>(
  current: readonly CodeGraphSymbol[],
  indexed: readonly Indexed[],
): {readonly current: readonly CodeGraphSymbol[]; readonly removed: readonly Indexed[]} {
  const remaining = new Map<string, Indexed[]>();
  for (const symbol of indexed) {
    const known = remaining.get(declarationKey(symbol));
    if (known === undefined) remaining.set(declarationKey(symbol), [symbol]);
    else known.push(symbol);
  }
  const matched = EffectArray.map(current, symbol => {
    const counterpart = remaining.get(declarationKey(symbol))?.shift();
    return counterpart === undefined ? symbol : {...symbol, id: counterpart.id};
  });
  return {current: matched, removed: EffectArray.flatMap([...remaining.values()], symbols => symbols)};
}
