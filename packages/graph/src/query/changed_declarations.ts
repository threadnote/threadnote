import {Array as EffectArray, Effect, FileSystem, Option, Order, Path} from 'effect';
import * as EffectString from 'effect/String';
import {runBinaryCommandEffect} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import {extractFileFacts} from '../extractor.js';
import {parseGitCatFileBatch} from '../inventory.js';
import {readBoundedContainedStableRegularFile} from '../inventory/contained_file.js';
import {CodeGraphLanguagePackRegistry} from '../languages/registry.js';
import {isTypeScriptSource} from '../typescript_runtime.js';
import type {CodeGraphInventoryFile, CodeGraphSymbol} from '../types.js';

/** Changed files compared in one request, and the bytes of one file and of all files on one side. */
const FILE_LIMIT = 64;
const FILE_BYTES_LIMIT = 1_048_576;
const SIDE_BYTES_LIMIT = 4 * 1_048_576;
const GIT_TIMEOUT_MILLISECONDS = 30_000;
const TREE_OUTPUT_BYTES = 1_048_576;
/** Git looks for a NUL byte in the same prefix to call a file binary. */
const BINARY_PREFIX_BYTES = 8_000;

/** Declarations checked on each side of one changed file, without the locals of functions and values. */
export const CHANGED_FILE_DECLARATION_LIMIT = 500;

/** Kinds whose nested declarations are locals, not separate contracts. */
const LOCAL_SCOPE_KINDS = new Set(['constant', 'constructor', 'function', 'method', 'variable']);
/** Graph nodes that describe a file or a comment, not a declaration. */
const NON_DECLARATION_KINDS = new Set(['module', 'rationale']);

export interface LineRange {
  readonly start: number;
  readonly end: number;
}

/** Changed lines of one file: `old` in the base content, `new` in the current content. */
export interface ChangedLines {
  readonly old: readonly LineRange[];
  readonly new: readonly LineRange[];
}

/** One changed declaration. Declarations of a file with the same kind and qualified name, such as overloads, are one. */
export interface ChangedDeclaration {
  readonly symbol: CodeGraphSymbol;
  /** Kinds under which the graph can know it: its own, and its base kind when the change replaced the kind. */
  readonly kinds: readonly string[];
  /** Only the base content has the declaration; its line is a base line. */
  readonly removed: boolean;
}

export type ChangedFile =
  | {
      readonly state: 'compared';
      readonly changed: readonly ChangedDeclaration[];
      /** A side has more declarations than the limit, so later ones were not checked. */
      readonly truncated: boolean;
      /** False when the current content has syntax errors, so only the changed base lines were used. */
      readonly parses: boolean;
      /** Present when the current file exists and parses. */
      readonly current?: {readonly content: string; readonly declarations: readonly CodeGraphSymbol[]};
    }
  /** The content could not be compared, so every indexed declaration counts as changed. */
  | {readonly state: 'whole'; readonly reason: string};

export const declarationKey = (symbol: Pick<CodeGraphSymbol, 'kind' | 'qualifiedName'>) =>
  `${symbol.kind}\0${symbol.qualifiedName}`;

/** The declarations of one file that are contracts: no file or comment nodes and no locals of a function or value. */
export function contractDeclarations<Symbol extends CodeGraphSymbol>(symbols: readonly Symbol[]): readonly Symbol[] {
  const scopes = new Map<string, Symbol[]>();
  for (const symbol of symbols) {
    if (!LOCAL_SCOPE_KINDS.has(symbol.kind)) continue;
    const known = scopes.get(symbol.qualifiedName);
    if (known === undefined) scopes.set(symbol.qualifiedName, [symbol]);
    else known.push(symbol);
  }
  const isLocal = (symbol: Symbol) => {
    const parts = EffectString.split('.')(symbol.qualifiedName);
    for (let size = 1; size < parts.length; size += 1) {
      const owners = scopes.get(EffectArray.join(EffectArray.take(parts, size), '.')) ?? [];
      // The span test keeps a namespace member whose name only looks nested in a merged function.
      if (
        EffectArray.some(
          owners,
          owner => owner.span.line <= symbol.span.line && owner.span.endLine >= symbol.span.endLine,
        )
      )
        return true;
    }
    return false;
  };
  return EffectArray.filter(symbols, symbol => !NON_DECLARATION_KINDS.has(symbol.kind) && !isLocal(symbol));
}

const byLine = Order.mapInput(Order.Number, (symbol: CodeGraphSymbol) => symbol.span.line);

const overlapping = (symbols: readonly CodeGraphSymbol[], ranges: readonly LineRange[]) =>
  EffectArray.filter(symbols, symbol =>
    EffectArray.some(ranges, range => symbol.span.line <= range.end && symbol.span.endLine >= range.start),
  );

/**
 * The declarations that a change touches: a current one whose span overlaps a changed current line, or a base one whose
 * span overlaps a changed base line. `current` is undefined for a deleted file. When the current content does not
 * parse, its spans and its missing names prove nothing, so only the base side selects and nothing is called removed.
 */
export function selectChangedDeclarations(input: {
  readonly base: readonly CodeGraphSymbol[];
  readonly current: readonly CodeGraphSymbol[] | undefined;
  readonly lines: ChangedLines;
  readonly parses: boolean;
}): {readonly changed: readonly ChangedDeclaration[]; readonly truncated: boolean} {
  const base = EffectArray.sort(contractDeclarations(input.base), byLine);
  const current = EffectArray.sort(contractDeclarations(input.current ?? []), byLine);
  const currentByKey = new Map<string, CodeGraphSymbol>();
  const currentByName = new Map<string, CodeGraphSymbol>();
  for (const symbol of current) {
    if (!currentByKey.has(declarationKey(symbol))) currentByKey.set(declarationKey(symbol), symbol);
    if (!currentByName.has(symbol.qualifiedName)) currentByName.set(symbol.qualifiedName, symbol);
  }
  const changed = new Map<string, ChangedDeclaration>();
  const add = (symbol: CodeGraphSymbol, kind: string, removed: boolean) => {
    const known = changed.get(declarationKey(symbol));
    changed.set(declarationKey(symbol), {
      symbol: known?.symbol ?? symbol,
      kinds: [...new Set([...(known?.kinds ?? [symbol.kind]), kind])],
      removed,
    });
  };
  if (input.parses)
    for (const symbol of overlapping(EffectArray.take(current, CHANGED_FILE_DECLARATION_LIMIT), input.lines.new))
      add(symbol, symbol.kind, false);
  const checkedBase = EffectArray.take(base, CHANGED_FILE_DECLARATION_LIMIT);
  for (const symbol of input.current === undefined ? checkedBase : overlapping(checkedBase, input.lines.old)) {
    const counterpart = currentByKey.get(declarationKey(symbol)) ?? currentByName.get(symbol.qualifiedName);
    add(counterpart ?? symbol, symbol.kind, counterpart === undefined && input.parses);
  }
  return {
    changed: EffectArray.sort(
      [...changed.values()],
      Order.mapInput(Order.Number, (entry: ChangedDeclaration) => entry.symbol.span.line),
    ),
    truncated: Math.max(base.length, current.length) > CHANGED_FILE_DECLARATION_LIMIT,
  };
}

interface BaseEntry {
  readonly blobId: string;
  readonly path: string;
  readonly regular: boolean;
  readonly size: number;
}

/** Paths are never patterns, and a missing object is never fetched from a remote. */
const gitEnvironment = Effect.map(SystemInfo, system => ({
  ...system.environment(),
  GIT_LITERAL_PATHSPECS: '1',
  GIT_NO_LAZY_FETCH: '1',
}));

/** The tree entries of the paths at the base commit; a path that the base does not have is absent. */
const readBaseEntries = Effect.fn('codeGraph.changedDeclarations.baseEntries')(function* (
  repoRoot: string,
  baseCommit: string,
  paths: readonly string[],
) {
  const result = yield* runBinaryCommandEffect(
    'git',
    ['-C', repoRoot, 'ls-tree', '-l', '-z', '--full-tree', baseCommit, '--', ...paths],
    {env: yield* gitEnvironment, maxOutputBytes: TREE_OUTPUT_BYTES, timeoutMs: GIT_TIMEOUT_MILLISECONDS},
  );
  const entries = new Map<string, BaseEntry>();
  for (const line of EffectString.split('\0')(new TextDecoder().decode(result.stdout))) {
    const match = /^(\d+) (\w+) ([0-9a-f]+) +(\d+|-)\t(.+)$/su.exec(line);
    if (match === null) continue;
    const [, mode, type, blobId, size, path] = match;
    entries.set(path, {
      blobId,
      path,
      regular: type === 'blob' && EffectString.startsWith('100')(mode),
      size: size === '-' ? 0 : Number(size),
    });
  }
  return entries;
});

const readBaseBlobs = Effect.fn('codeGraph.changedDeclarations.baseBlobs')(function* (
  repoRoot: string,
  entries: readonly BaseEntry[],
) {
  if (entries.length === 0) return new Map<string, Uint8Array>();
  const result = yield* runBinaryCommandEffect('git', ['-C', repoRoot, 'cat-file', '--batch'], {
    env: yield* gitEnvironment,
    input: new TextEncoder().encode(
      EffectArray.join(
        EffectArray.map(entries, entry => `${entry.blobId}\n`),
        '',
      ),
    ),
    maxOutputBytes: EffectArray.reduce(entries, 0, (total, entry) => total + entry.size + 256),
    timeoutMs: GIT_TIMEOUT_MILLISECONDS,
  });
  const blobs = yield* Effect.try(() => parseGitCatFileBatch(result.stdout, entries));
  return new Map(EffectArray.zipWith(entries, blobs, (entry, bytes) => [entry.path, bytes] as const));
});

const WHOLE_FILE_REASONS = {
  binary: 'binary content',
  files: `only the first ${FILE_LIMIT} changed files are compared`,
  git: 'the base content could not be read from Git',
  lines: 'the diff gives no line ranges',
  parse: 'the declarations could not be extracted',
  read: 'the current file could not be read as a regular file',
  size: 'the content is over the 1 MiB file limit or the 4 MiB total',
} as const;

const whole = (reason: keyof typeof WHOLE_FILE_REASONS): ChangedFile => ({
  state: 'whole',
  reason: WHOLE_FILE_REASONS[reason],
});

/** Reserves the bytes of one side in path order; a file past a bound is left out and does not use the rest. */
function byteBudget() {
  let used = 0;
  return (size: number) => {
    if (size > FILE_BYTES_LIMIT || used + size > SIDE_BYTES_LIMIT) return false;
    used += size;
    return true;
  };
}

const isBinary = (bytes: Uint8Array) => bytes.subarray(0, BINARY_PREFIX_BYTES).includes(0);
const normalizeLines = EffectString.replaceAll('\r\n', '\n');

/**
 * Compare the declarations of changed files between the base commit and the worktree, with the extractor that the index
 * uses. The graph is not read, so the result does not depend on the age of the index. A path that the base does not
 * have, that no extractor accepts or whose content did not change has no entry.
 */
export const readChangedDeclarations = Effect.fn('codeGraph.changedDeclarations.read')(function* (input: {
  readonly baseCommit: string;
  /** Changed lines per path; a path without them is compared only when it was deleted. */
  readonly lines: ReadonlyMap<string, ChangedLines>;
  readonly paths: readonly string[];
  readonly repoRoot: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const registry = yield* CodeGraphLanguagePackRegistry;
  const result = new Map<string, ChangedFile>();
  const languages = new Map(
    EffectArray.flatMap(input.paths, file =>
      Option.match(registry.match(file), {onNone: () => [], onSome: match => [[file, match.language] as const]}),
    ),
  );
  if (languages.size === 0) return result;
  const entries = yield* readBaseEntries(input.repoRoot, input.baseCommit, [...languages.keys()]).pipe(Effect.option);
  if (Option.isNone(entries)) {
    for (const file of languages.keys()) result.set(file, whole('git'));
    return result;
  }
  const reserveBase = byteBudget();
  const readable: BaseEntry[] = [];
  let compared = 0;
  for (const file of languages.keys()) {
    const entry = entries.value.get(file);
    if (entry === undefined) continue;
    compared += 1;
    if (compared > FILE_LIMIT) result.set(file, whole('files'));
    else if (!entry.regular) result.set(file, whole('read'));
    else if (!reserveBase(entry.size)) result.set(file, whole('size'));
    else readable.push(entry);
  }
  const blobs = yield* readBaseBlobs(input.repoRoot, readable).pipe(Effect.option);
  const reserveCurrent = byteBudget();

  const extract = (file: string, bytes: Uint8Array, content: string) =>
    Effect.gen(function* () {
      // The extractors are synchronous; yielding before each one lets the request deadline interrupt the read.
      yield* Effect.yieldNow;
      const source: CodeGraphInventoryFile = {
        blobId: '',
        bytes,
        content,
        contentHash: '',
        language: languages.get(file) ?? '',
        mode: '100644',
        path: file,
        size: bytes.byteLength,
        source: 'worktree',
      };
      // The native TypeScript extractor needs a session that only the index workers own; the bundled one does not.
      return isTypeScriptSource(file)
        ? yield* Effect.try(() => extractFileFacts(source))
        : yield* registry.extractRawFile(source);
    }).pipe(Effect.option);

  for (const {path: file} of readable) {
    const baseBytes = Option.isSome(blobs) ? blobs.value.get(file) : undefined;
    if (baseBytes === undefined) {
      result.set(file, whole('git'));
      continue;
    }
    const info = yield* fs.lstat(path.join(input.repoRoot, file)).pipe(Effect.option);
    let current: {readonly bytes: Uint8Array; readonly content: string} | undefined;
    if (Option.isSome(info)) {
      if (info.value.type === 'File' && !reserveCurrent(Number(info.value.size))) {
        result.set(file, whole('size'));
        continue;
      }
      const bytes = yield* readBoundedContainedStableRegularFile(fs, path, input.repoRoot, file, FILE_BYTES_LIMIT).pipe(
        Effect.option,
      );
      if (Option.isNone(bytes)) {
        result.set(file, whole('read'));
        continue;
      }
      current = {bytes: bytes.value, content: new TextDecoder().decode(bytes.value)};
    }
    if (isBinary(baseBytes) || (current !== undefined && isBinary(current.bytes))) {
      result.set(file, whole('binary'));
      continue;
    }
    const baseContent = new TextDecoder().decode(baseBytes);
    const lines = input.lines.get(file);
    if (current !== undefined && lines === undefined) {
      // A mode change alone has no line ranges and touches no declaration.
      if (normalizeLines(current.content) !== normalizeLines(baseContent)) result.set(file, whole('lines'));
      continue;
    }
    const baseFacts = yield* extract(file, baseBytes, baseContent);
    const currentFacts = current === undefined ? Option.none() : yield* extract(file, current.bytes, current.content);
    if (Option.isNone(baseFacts) || (current !== undefined && Option.isNone(currentFacts))) {
      result.set(file, whole('parse'));
      continue;
    }
    // The only other diagnostic of the extractors states a bound on calls, which does not change the declarations.
    const parses =
      Option.isNone(currentFacts) ||
      EffectArray.every(
        currentFacts.value.diagnostics,
        EffectString.includes('call and construct relationships were bounded'),
      );
    const symbols = Option.isSome(currentFacts) ? currentFacts.value.symbols : undefined;
    const selected = selectChangedDeclarations({
      base: baseFacts.value.symbols,
      current: symbols,
      lines: lines ?? {new: [], old: []},
      parses,
    });
    result.set(file, {
      ...selected,
      parses,
      state: 'compared',
      ...(current === undefined || symbols === undefined || !parses
        ? {}
        : {
            current: {
              content: current.content,
              declarations: EffectArray.take(contractDeclarations(symbols), CHANGED_FILE_DECLARATION_LIMIT),
            },
          }),
    });
  }
  return result;
});
