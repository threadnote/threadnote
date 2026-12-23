import {Array as EffectArray, Effect, FileSystem, Option, Order, Path} from 'effect';
import * as EffectString from 'effect/String';
import {runBinaryCommandEffect} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import {extractFileFacts} from '../extractor.js';
import {parseGitCatFileBatch} from '../inventory.js';
import {readBoundedContainedStableRegularFile} from '../inventory/contained_file.js';
import {appearsBinary} from '../inventory/content.js';
import {CodeGraphLanguagePackRegistry} from '../languages/registry.js';
import {createSourceLineIndex} from '../languages/source_line_index.js';
import {isTestSourcePath} from '../test_source_path.js';
import {isTypeScriptSource} from '../typescript_runtime.js';
import type {CodeGraphFileFacts, CodeGraphInventoryFile, CodeGraphSymbol} from '../types.js';
import {formattingComparison, type SourceRegion} from './formatting_equality.js';

/** Changed files compared in one request, and the bytes of one file and of all files on one side. */
const FILE_LIMIT = 64;
const FILE_BYTES_LIMIT = 1_048_576;
const SIDE_BYTES_LIMIT = 4 * 1_048_576;
const GIT_TIMEOUT_MILLISECONDS = 30_000;
const TREE_OUTPUT_BYTES = 1_048_576;

/** Declarations checked on each side of one changed file, without the locals of functions and values. */
export const CHANGED_FILE_DECLARATION_LIMIT = 500;

/** Kinds whose nested declarations are locals, not separate contracts. */
const LOCAL_SCOPE_KINDS = new Set(['constant', 'constructor', 'function', 'method', 'variable']);
/** Graph nodes that describe a file or a comment, not a declaration. */
const NON_DECLARATION_KINDS = new Set(['module', 'rationale']);

/** One changed declaration. Declarations of a file with the same kind and qualified name, such as overloads, are one. */
export interface ChangedDeclaration {
  readonly symbol: CodeGraphSymbol;
  /** Kinds under which the graph can know it: its own, and its base kind when the change replaced the kind. */
  readonly kinds: readonly string[];
  /** Only the base content has the declaration; its line is a base line. */
  readonly removed: boolean;
  /** Lines of the longest span that the declaration has in the base or the current content. */
  readonly lines: number;
}

export type ChangedFile =
  | {
      readonly state: 'compared';
      readonly changed: readonly ChangedDeclaration[];
      /** Text outside the declarations of a source file that is no test changed, such as an export list. */
      readonly outsideChanged: boolean;
      /** A side has more declarations than the limit, so later ones were not checked. */
      readonly truncated: boolean;
      /** False when the current content has syntax errors, so only base declarations were checked. */
      readonly parses: boolean;
      /** Present when the current file exists and parses. */
      readonly current?: {readonly content: string; readonly declarations: readonly CodeGraphSymbol[]};
    }
  /** The content could not be compared, so every indexed declaration counts as changed. */
  | {
      readonly state: 'whole';
      readonly reason: string;
      /** False for an image or a document, which is not expected to have declarations. */
      readonly source: boolean;
    };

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

/** The text without a byte-order mark and with one form of line ending; its lines keep their numbers. */
const normalizeText = (content: string) =>
  EffectString.replace(/\r\n?/gu, '\n')(EffectString.replace(/^\uFEFF/u, '')(content));

/** The line that a span ends on. A span that ends at the start of a line does not cover that line. */
const lastLine = ({endColumn, endLine, line}: CodeGraphSymbol['span']) =>
  endColumn === 1 && endLine > line ? endLine - 1 : endLine;

/** The region of the full source lines of a span, with the line numbers that the extractors use. */
function spanRegion(text: string) {
  const {lineStarts} = createSourceLineIndex(text);
  return ({span}: CodeGraphSymbol): SourceRegion => ({
    start: lineStarts[span.line - 1] ?? text.length,
    end: lineStarts[lastLine(span)] ?? text.length,
  });
}

/**
 * Import statements of several names that give no import edge, as Go, Rust and others write them. The bound keeps the
 * search linear. A `pub use` is a re-export and stays.
 */
const LISTED_IMPORT =
  /^(?:from\s+\S+\s+import\s*(?:\([^)]{0,4000}\)|(?:.*\\\n){0,100}.*)|use\s[^;]{0,4000};|import\s*\([^)]{0,4000}\))/gmu;

/**
 * The lines that no declaration and no import covers, without blank lines and lines that hold only a `//`, `#` or block
 * comment. This reads the lines without a parser, so a comment that shares a line with code stays.
 */
function outsideCode({imports, text}: FileSide, declarations: readonly CodeGraphSymbol[]): string {
  const {lineStarts} = createSourceLineIndex(text);
  const outside: string[] = [];
  let next = 1;
  const addUntil = (end: number) => {
    for (; next < end; next += 1)
      outside.push(EffectString.trim(EffectString.slice(lineStarts[next - 1], lineStarts[next])(text)));
  };
  const covered = EffectArray.sort(
    [...EffectArray.map(declarations, symbol => symbol.span), ...(imports ?? [])],
    Order.mapInput(Order.Number, (span: CodeGraphSymbol['span']) => span.line),
  );
  for (const span of covered) {
    addUntil(span.line);
    next = Math.max(next, lastLine(span) + 1);
  }
  addUntil(lineStarts.length + 1);
  const lastClose = Option.getOrElse(EffectArray.findLastIndex(outside, EffectString.includes('*/')), () => -1);
  let inComment = false;
  const kept = EffectArray.filter(
    EffectArray.map(outside, (line, index) => {
      inComment ||= index <= lastClose && EffectString.startsWith('/*')(line);
      if (!inComment) return line;
      const close = EffectString.indexOf('*/')(line);
      if (Option.isNone(close)) return '';
      inComment = false;
      return EffectString.trim(EffectString.slice(close.value + 2)(line));
    }),
    line => line !== '' && !/^(?:\/\/|#(?:[\s#!]|$))/u.test(line),
  );
  const code = EffectArray.join(kept, '\n');
  if (imports === undefined) return code;
  return EffectArray.join(
    EffectArray.filter(
      EffectString.split('\n')(EffectString.replace(LISTED_IMPORT, '')(code)),
      EffectString.isNonEmpty,
    ),
    '\n',
  );
}

/** The names that a package file `__init__.py` imports are the names of the package, so its imports count as code. */
const importSpans = (path: string, facts: CodeGraphFileFacts) =>
  EffectString.endsWith('__init__.py')(path)
    ? undefined
    : EffectArray.flatMap(facts.edges, edge => (edge.relation === 'imports' ? [edge.evidenceSpan] : []));

/** One side of a changed file. `complete` is false when the extractor reported a limit or an error. */
interface FileSide {
  readonly complete: boolean;
  /** Spans of the import statements; a re-export is none. Undefined when the imports count as code. */
  readonly imports: readonly CodeGraphSymbol['span'][] | undefined;
  readonly symbols: readonly CodeGraphSymbol[];
  readonly text: string;
}

const NO_FILE: FileSide = {complete: true, imports: [], symbols: [], text: ''};

function fileDeclarations({symbols, text}: FileSide) {
  const all = EffectArray.sort(contractDeclarations(symbols), byLine);
  const regionOf = spanRegion(text);
  const linesOf = (symbol: CodeGraphSymbol) => {
    const {end, start} = regionOf(symbol);
    return EffectString.replace(/[\n\u2028\u2029]$/u, '')(EffectString.slice(start, end)(text));
  };
  const groups = new Map<string, CodeGraphSymbol[]>();
  for (const symbol of all) {
    const known = groups.get(declarationKey(symbol));
    if (known === undefined) groups.set(declarationKey(symbol), [symbol]);
    else known.push(symbol);
  }
  const padded = `\n${text}\n`;
  const held = new Map<string, boolean>();
  return {
    all,
    checked: [...new Set(EffectArray.map(EffectArray.take(all, CHANGED_FILE_DECLARATION_LIMIT), declarationKey))],
    groups,
    linesOf,
    regionOf,
    /** Whether the same full lines are anywhere in the file. */
    holds: (lines: string) => {
      const known = held.get(lines) ?? EffectString.includes(`\n${lines}\n`)(padded);
      held.set(lines, known);
      return known;
    },
  };
}

const longest = (...sides: readonly (readonly CodeGraphSymbol[])[]) =>
  Math.max(0, ...EffectArray.map(EffectArray.flatten(sides), ({span}) => span.endLine - span.line + 1));

/**
 * The declarations whose source lines differ between the two sides, and those that only one side has. A declaration
 * that only moved is the same, and so is one of a TypeScript or JavaScript file that differs only in its formatting; in
 * other languages white space can have a meaning. `current` is undefined for a deleted file. When the current content
 * does not parse, its declarations prove nothing: a base declaration is then changed when its lines are nowhere in the
 * current text, and none is called removed. When a side is incomplete, a declaration that it misses must also have no
 * equal lines there.
 */
function selectChangedDeclarations(path: string, base: FileSide, current: FileSide | undefined, parses: boolean) {
  const before = fileDeclarations(base);
  const after = fileDeclarations(current ?? NO_FILE);
  const complete = base.complete && current?.complete !== false;
  const onlyFormatted =
    parses && complete && current !== undefined && isTypeScriptSource(path)
      ? formattingComparison(path, base.text, current.text)
      : () => false;
  const changed: ChangedDeclaration[] = [];
  const replacedKinds = new Map<string, string[]>();
  for (const key of before.checked) {
    const old = before.groups.get(key) ?? [];
    const now = after.groups.get(key) ?? [];
    const oldLines = EffectArray.map(old, before.linesOf);
    const gone = () => EffectArray.findFirst(old, (_, index) => !after.holds(oldLines[index] ?? ''));
    if (!parses) {
      const missing = gone();
      if (Option.isSome(missing))
        changed.push({
          symbol: now[0] ?? missing.value,
          kinds: [missing.value.kind],
          lines: longest(old, now),
          removed: false,
        });
    } else if (now.length === 0) {
      const [symbol] = old;
      if (symbol === undefined || (!complete && Option.isNone(gone()))) continue;
      const replacement = EffectArray.findFirst(
        after.all,
        entry => entry.qualifiedName === symbol.qualifiedName && !before.groups.has(declarationKey(entry)),
      );
      if (Option.isNone(replacement)) changed.push({symbol, kinds: [symbol.kind], lines: longest(old), removed: true});
      else {
        const replaced = declarationKey(replacement.value);
        replacedKinds.set(replaced, [...(replacedKinds.get(replaced) ?? []), symbol.kind]);
      }
    } else {
      const different = EffectArray.findFirst(
        now,
        (entry, index) =>
          after.linesOf(entry) !== oldLines[index] &&
          (now.length !== old.length || !onlyFormatted(before.regionOf(old[index]), after.regionOf(entry))),
      );
      if (Option.isSome(different) || now.length !== old.length)
        changed.push({
          symbol: Option.getOrElse(different, () => now[0] ?? old[0]),
          kinds: [now[0]?.kind ?? ''],
          lines: longest(old, now),
          removed: false,
        });
    }
  }
  for (const key of parses ? new Set([...after.checked, ...replacedKinds.keys()]) : []) {
    const now = after.groups.get(key) ?? [];
    const [symbol] = now;
    if (symbol === undefined || before.groups.has(key)) continue;
    if (!complete && EffectArray.every(now, entry => before.holds(after.linesOf(entry)))) continue;
    changed.push({
      symbol,
      kinds: [symbol.kind, ...(replacedKinds.get(key) ?? [])],
      lines: longest(now),
      removed: false,
    });
  }
  return {
    changed: EffectArray.sort(
      changed,
      Order.mapInput(Order.Number, (entry: ChangedDeclaration) => entry.symbol.span.line),
    ),
    declarations: EffectArray.take(after.all, CHANGED_FILE_DECLARATION_LIMIT),
    outsideChanged:
      parses &&
      outsideCode(base, before.all) !== outsideCode(current ?? NO_FILE, after.all) &&
      !onlyFormatted({start: 0, end: base.text.length}, {start: 0, end: current?.text.length ?? 0}),
    truncated: Math.max(before.all.length, after.all.length) > CHANGED_FILE_DECLARATION_LIMIT,
  };
}

/**
 * What the extractors report for text that does not parse: a TypeScript message with its line, the recovery of a
 * tree-sitter parser, and the errors of the JSON and YAML parsers. Every other message states a limit of the extraction.
 */
const SYNTAX_ERROR = /^:\d+: |parser recovered from one or more syntax errors$|JSON Parse error|\(\d+:\d+\)/u;

/** Whether the diagnostics of a file say that its text does not parse. */
export const reportsSyntaxError = (file: string, diagnostics: readonly string[]): boolean =>
  EffectArray.some(diagnostics, message =>
    SYNTAX_ERROR.test(EffectString.startsWith(file)(message) ? EffectString.slice(file.length)(message) : message),
  );

interface BaseEntry {
  readonly blobId: string;
  readonly path: string;
  readonly regular: boolean;
  readonly size: number;
}

/** Paths are never patterns, and a missing object is never fetched from a remote. */
const gitEnvironment = Effect.map(SystemInfo, system => ({
  ...system.environment(),
  // An older Git ignores GIT_NO_LAZY_FETCH. Without an allowed protocol its fetch fails.
  GIT_ALLOW_PROTOCOL: '',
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
  parse: 'the declarations could not be extracted',
  read: 'the current file could not be read as a regular file',
  size: 'the content is over the 1 MiB file limit or the 4 MiB total',
} as const;

interface ChangedSourceLimits {
  readonly fileBytes: number;
  /** All files of the base or of the worktree. */
  readonly sideBytes: number;
}

/** Reserves the bytes of one side in path order; a file past a bound is left out and does not use the rest. */
function byteBudget({fileBytes, sideBytes}: ChangedSourceLimits) {
  let used = 0;
  return (size: number) => {
    if (size > fileBytes || used + size > sideBytes) return false;
    used += size;
    return true;
  };
}

/**
 * Compare the declarations of changed files between the base commit and the worktree, with the extractor that the index
 * uses. The graph is not read, so the result does not depend on the age of the index. A path that the base does not
 * have, that no extractor accepts or whose content did not change has no entry.
 */
export const readChangedDeclarations = Effect.fn('codeGraph.changedDeclarations.read')(function* (input: {
  readonly baseCommit: string;
  readonly paths: readonly string[];
  readonly repoRoot: string;
  /** Smaller bounds for a caller that must answer fast; a file past them counts as changed as a whole. */
  readonly limits?: ChangedSourceLimits;
}) {
  const limits = input.limits ?? {fileBytes: FILE_BYTES_LIMIT, sideBytes: SIDE_BYTES_LIMIT};
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const registry = yield* CodeGraphLanguagePackRegistry;
  const result = new Map<string, ChangedFile>();
  const matches = new Map(
    EffectArray.flatMap(input.paths, file =>
      Option.match(registry.match(file), {onNone: () => [], onSome: match => [[file, match] as const]}),
    ),
  );
  const setWhole = (file: string, reason: keyof typeof WHOLE_FILE_REASONS) => {
    const role = matches.get(file)?.role;
    result.set(file, {
      reason: WHOLE_FILE_REASONS[reason],
      source: role !== 'corpus' && role !== 'documentation',
      state: 'whole',
    });
  };
  if (matches.size === 0) return result;
  const entries = yield* readBaseEntries(input.repoRoot, input.baseCommit, [...matches.keys()]).pipe(Effect.option);
  if (Option.isNone(entries)) {
    for (const file of matches.keys()) setWhole(file, 'git');
    return result;
  }
  const reserveBase = byteBudget(limits);
  const readable: BaseEntry[] = [];
  let compared = 0;
  for (const file of matches.keys()) {
    const entry = entries.value.get(file);
    if (entry === undefined) continue;
    compared += 1;
    if (compared > FILE_LIMIT) setWhole(file, 'files');
    else if (!entry.regular) setWhole(file, 'read');
    else if (!reserveBase(entry.size)) setWhole(file, 'size');
    else readable.push(entry);
  }
  const blobs = yield* readBaseBlobs(input.repoRoot, readable).pipe(Effect.option);
  const reserveCurrent = byteBudget(limits);

  const extract = (file: string, bytes: Uint8Array, content: string) =>
    Effect.gen(function* () {
      // The extractors are synchronous; yielding before each one lets the request deadline interrupt the read.
      yield* Effect.yieldNow;
      const source: CodeGraphInventoryFile = {
        blobId: '',
        bytes,
        content,
        contentHash: '',
        language: matches.get(file)?.language ?? '',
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
      setWhole(file, 'git');
      continue;
    }
    const info = yield* fs.lstat(path.join(input.repoRoot, file)).pipe(Effect.option);
    let current: {readonly bytes: Uint8Array; readonly content: string} | undefined;
    if (Option.isSome(info)) {
      if (info.value.type === 'File' && !reserveCurrent(Number(info.value.size))) {
        setWhole(file, 'size');
        continue;
      }
      const bytes = yield* readBoundedContainedStableRegularFile(fs, path, input.repoRoot, file, limits.fileBytes).pipe(
        Effect.option,
      );
      if (Option.isNone(bytes)) {
        setWhole(file, 'read');
        continue;
      }
      current = {bytes: bytes.value, content: new TextDecoder().decode(bytes.value)};
    }
    const baseContent = new TextDecoder().decode(baseBytes);
    const baseText = normalizeText(baseContent);
    const currentText = current === undefined ? undefined : normalizeText(current.content);
    // For example a mode change, or a file that only left the Git index.
    if (baseText === currentText) continue;
    if (appearsBinary(baseBytes) || (current !== undefined && appearsBinary(current.bytes))) {
      setWhole(file, 'binary');
      continue;
    }
    const baseFacts = yield* extract(file, baseBytes, baseContent);
    const currentFacts = current === undefined ? Option.none() : yield* extract(file, current.bytes, current.content);
    if (Option.isNone(baseFacts) || (current !== undefined && Option.isNone(currentFacts))) {
      setWhole(file, 'parse');
      continue;
    }
    const diagnostics = Option.isSome(currentFacts) ? currentFacts.value.diagnostics : [];
    const parses = !reportsSyntaxError(file, diagnostics);
    const {changed, declarations, outsideChanged, truncated} = selectChangedDeclarations(
      file,
      {
        complete: baseFacts.value.diagnostics.length === 0,
        imports: importSpans(file, baseFacts.value),
        symbols: baseFacts.value.symbols,
        text: baseText,
      },
      Option.isNone(currentFacts) || currentText === undefined
        ? undefined
        : {
            complete: diagnostics.length === 0,
            imports: importSpans(file, currentFacts.value),
            symbols: currentFacts.value.symbols,
            text: currentText,
          },
      parses,
    );
    result.set(file, {
      changed,
      outsideChanged: outsideChanged && matches.get(file)?.role === 'source' && !isTestSourcePath(file),
      parses,
      state: 'compared',
      truncated,
      ...(current === undefined || !parses ? {} : {current: {content: current.content, declarations}}),
    });
  }
  return result;
});
