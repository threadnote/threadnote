/**
 * Links to one function without a code graph. A reference `path#name` names a declaration of a file. Capture finds it
 * with the parser of that one file; a later check finds the same text again without a parser.
 */
import {Array as EffectArray, Effect, Fiber, FileSystem, Option, Path, Predicate} from 'effect';
import * as EffectString from 'effect/String';
import {
  CODE_GRAPH_SOURCE_SPAN_CANONICALIZATION_V1,
  canonicalSourceText,
  createCodeGraphSourceSpanCanonicalizer,
} from '@threadnote/graph/citation/primitives';
import {
  inspectContainedStableRegularFile,
  readBoundedContainedStableRegularFile,
} from '@threadnote/graph/inventory/contained_file';
import {decodeUtf8} from '@threadnote/graph/inventory/content';
import {BUILTIN_LANGUAGE_PACK_REGISTRY, CodeGraphLanguagePackRegistry} from '@threadnote/graph/languages/registry';
import {LINE_COMMENT_LANGUAGES} from '@threadnote/graph/languages/tree_sitter_assets';
import {contractDeclarations, reportsSyntaxError} from '@threadnote/graph/query/changed_declarations';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import type {CodeGraphSymbol} from '@threadnote/graph/types';
import {isTypeScriptSource} from '@threadnote/graph/typescript_runtime';
import type {MemoryCodeCitationSymbolTargetV1, MemoryCodeCitationV1} from '@threadnote/memory/code/citation';
import type {MemoryRecord} from '@threadnote/memory/document';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {codeGraphEnabled, type RuntimeConfig} from '@threadnote/workspace/config';
import {extractHistoricalCitationFacts} from './evidence_excerpt.js';

/** The largest file that a citation reads. */
export const CITED_SOURCE_MAXIMUM_BYTES = 4 * 1_048_576;

/** The time for the parser of one save. */
export const CITED_SOURCE_PARSE_MILLISECONDS = 10_000;
/** The time for a parser to stop and to release its lock. */
const PARSER_STOP_MILLISECONDS = 1_000;

const isRegularFile = Effect.fn('citation.isRegularFile')(function* (root: string, relative: string) {
  return yield* inspectContainedStableRegularFile(yield* FileSystem.FileSystem, yield* Path.Path, root, relative).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
});

interface DeclarationRef {
  readonly name: string;
  readonly path: string;
}

const MAXIMUM_REF_BYTES = 4_096;
const MAXIMUM_REF_SPLITS = 8;

/** Each way to read a reference as `path#name`, from the last `#`. A path of only dots would mean a directory. */
function declarationSplits(ref: string): readonly DeclarationRef[] {
  if (new TextEncoder().encode(ref).byteLength > MAXIMUM_REF_BYTES) return [];
  const parts = EffectString.split('#')(ref);
  const splits = EffectArray.makeBy(Math.min(parts.length - 1, MAXIMUM_REF_SPLITS), index => ({
    name: EffectArray.join(EffectArray.takeRight(parts, index + 1), '#'),
    path: EffectArray.join(EffectArray.dropRight(parts, index + 1), '#'),
  }));
  return parts.length === 1 ? [] : EffectArray.filter(splits, ({path}) => !/^[./]*$/u.test(path));
}

/** The file and the declaration name of a reference. The path is only a guess when `found` is false. */
export const splitDeclarationRef = Effect.fn('citation.splitDeclarationRef')(function* (root: string, ref: string) {
  const splits = declarationSplits(ref);
  for (const split of splits) if (yield* isRegularFile(root, split.path)) return {...split, found: true};
  return {...(splits[0] ?? {name: '', path: ref}), found: false};
});

/** The paths that a reference can mean without a look at the files: first the file of `path#name`, then the exact text. */
export const codeRefTextPaths = (ref: string): readonly string[] => [
  ...new Set([declarationSplits(ref)[0]?.path ?? ref, ref]),
];

/**
 * The paths that each reference of a read can mean, the best one first. A file with the exact name wins, also when its
 * name contains `#`. A reference to no file keeps both readings, first the path of the file, so memories of a deleted file
 * stay reachable.
 */
export const codeRefPaths = Effect.fn('citation.codeRefPaths')(function* (callerCwd: string, refs: readonly string[]) {
  const unchanged = EffectArray.map(refs, (ref): readonly string[] => [ref]);
  if (!EffectArray.some(refs, EffectString.includes('#'))) return unchanged;
  const identity = yield* resolveRepositoryIdentity(callerCwd).pipe(Effect.option);
  if (Option.isNone(identity)) return unchanged;
  const root = identity.value.repoRoot;
  return yield* Effect.forEach(refs, ref =>
    Effect.gen(function* (): Effect.fn.Return<
      readonly string[],
      never,
      Effect.Services<ReturnType<typeof isRegularFile>>
    > {
      if (!EffectString.includes('#')(ref) || (yield* isRegularFile(root, ref))) return [ref];
      const {found, path} = yield* splitDeclarationRef(root, ref);
      return found ? [path] : codeRefTextPaths(ref);
    }),
  );
});

/** The best path of each reference, then the other readings, each path one time. */
export const uniqueCodeRefPaths = (paths: readonly (readonly string[])[]): readonly string[] => [
  ...new Set([...EffectArray.map(paths, ([path]) => path), ...EffectArray.flatten(paths)]),
];

export interface DeclarationSource {
  readonly declarations: readonly CodeGraphSymbol[];
  /** The hash of the bytes in the file. */
  readonly hash: string;
  readonly spans: CitedSpanSource;
  readonly text: string;
}

const readCitedSource = Effect.fn('citation.readCitedSource')(function* (root: string, relative: string) {
  return yield* readBoundedContainedStableRegularFile(
    yield* FileSystem.FileSystem,
    yield* Path.Path,
    root,
    relative,
    CITED_SOURCE_MAXIMUM_BYTES,
  ).pipe(Effect.orElseSucceed(() => undefined));
});

/** False when the file no longer has the bytes that the parser read. */
export const hasDeclarationSource = Effect.fn('citation.hasDeclarationSource')(function* (
  root: string,
  relative: string,
  source: DeclarationSource,
) {
  const bytes = yield* readCitedSource(root, relative);
  return bytes !== undefined && sha256HexSync(bytes) === source.hash;
});

/**
 * The declarations of one file from its parser. Undefined when the file cannot be read or does not parse in full, and
 * `timeout` when the parser gives no answer in time, and `parser-stopped` when it cannot start again in this process.
 */
export const readDeclarationSource = Effect.fn('citation.readDeclarationSource')(function* (
  root: string,
  relative: string,
  threadnoteHome: string,
  timeoutMilliseconds: number,
) {
  const packs = Option.getOrElse(
    yield* Effect.serviceOption(CodeGraphLanguagePackRegistry),
    () => BUILTIN_LANGUAGE_PACK_REGISTRY,
  );
  const matched = packs.match(relative);
  // The other language packs match patterns in the text, so their spans do not prove where a declaration ends.
  if (
    Option.isNone(matched) ||
    matched.value.role !== 'source' ||
    (matched.value.pack.assets.length === 0 && !isTypeScriptSource(relative))
  )
    return undefined;
  const bytes = yield* readCitedSource(root, relative);
  const text = bytes === undefined ? undefined : decodeUtf8(bytes);
  if (bytes === undefined || text === undefined) return undefined;
  const hash = sha256HexSync(bytes);
  const extraction = extractHistoricalCitationFacts(
    {
      blobId: '',
      content: text,
      contentHash: hash,
      language: matched.value.language,
      mode: '100644',
      path: relative,
      size: bytes.byteLength,
      source: 'worktree',
    },
    threadnoteHome,
  ).pipe(Effect.provideService(CodeGraphLanguagePackRegistry, packs));
  // An interrupt ends a parse, but not the wait for a free worker. The save leaves that wait after a short time. It then
  // gives its worker back without a parse.
  const answer = yield* Effect.acquireUseRelease(
    Effect.forkDetach(extraction),
    fiber => Fiber.join(fiber).pipe(Effect.timeoutOption(timeoutMilliseconds)),
    fiber => Fiber.interrupt(fiber).pipe(Effect.timeoutOption(PARSER_STOP_MILLISECONDS)),
  );
  if (Option.isNone(answer)) return 'timeout' as const;
  const facts = answer.value;
  if (facts === 'parser-stopped') return facts;
  const spans = citedSpanSource(bytes);
  if (facts === undefined || reportsSyntaxError(relative, facts.diagnostics)) return undefined;
  if (spans === undefined || spans === 'limit') return undefined;
  const source: DeclarationSource = {declarations: contractDeclarations(facts.symbols), hash, spans, text};
  return source;
});

/** The citation target of one declaration, or the reason why the name does not identify one text of the file. */
export function declarationTarget(source: DeclarationSource, name: string): MemoryCodeCitationSymbolTargetV1 | string {
  const [symbol, ...others] = EffectArray.filter(
    source.declarations,
    ({qualifiedName}) => name !== '' && (qualifiedName === name || EffectString.endsWith(`.${name}`)(qualifiedName)),
  );
  if (symbol === undefined) return 'the file has no such declaration';
  if (others.length > 0) return 'more than one declaration has this name';
  const result = createCodeGraphSourceSpanCanonicalizer(source.text).fragment(symbol.span);
  if (!result.ok || result.fragment.text === '') return 'its text cannot be read';
  const {sha256, text} = result.fragment;
  if (!declarationEnds(source.spans, symbol.language, symbol.span)) return 'the end of its text is not clear';
  const file = canonicalSourceText(source.text);
  const again = Option.map(EffectString.indexOf(text)(file), at => EffectString.slice(at + 1)(file));
  if (Option.exists(again, EffectString.includes(text))) return 'its text occurs more than once in the file';
  return {
    fragmentCanonicalization: CODE_GRAPH_SOURCE_SPAN_CANONICALIZATION_V1,
    fragmentHash: {algorithm: 'sha256', value: sha256},
    kind: 'symbol',
    language: symbol.language,
    name: symbol.name,
    nodeId: symbol.id,
    qualifiedName: symbol.qualifiedName,
    span: symbol.span,
    symbolKind: symbol.kind,
  };
}

type CitedSpan = MemoryCodeCitationSymbolTargetV1['span'];

/** The text of a file in the form that citations hash, with the byte position of each line. */
export interface CitedSpanSource {
  readonly bytes: Uint8Array;
  readonly lines: readonly string[];
  readonly starts: readonly number[];
}

/** Undefined for a file that is too large or is not text. The work on the file also uses the budget. */
export function citedSpanSource(raw: Uint8Array, budget?: CitedSpanBudget): CitedSpanSource | 'limit' | undefined {
  if (raw.byteLength > CITED_SOURCE_MAXIMUM_BYTES) return undefined;
  if (budget !== undefined) {
    const cost = raw.byteLength * SOURCE_COST;
    if (cost > budget.bytes) return 'limit';
    budget.bytes -= cost;
  }
  const content = decodeUtf8(raw);
  if (content === undefined) return undefined;
  const text = canonicalSourceText(content);
  const bytes = new TextEncoder().encode(text);
  const starts = [0];
  for (let at = bytes.indexOf(10); at !== -1; at = bytes.indexOf(10, at + 1)) starts.push(at + 1);
  return {bytes, lines: EffectString.split('\n')(text), starts};
}

/** The byte position of a one-based line and UTF-16 column. Undefined outside the line or inside a character. */
function byteOffset(source: CitedSpanSource, line: number, column: number): number | undefined {
  const text = source.lines[line - 1];
  if (text === undefined || column - 1 > text.length) return undefined;
  const start = source.starts[line - 1];
  const size = (source.starts[line] ?? source.bytes.byteLength + 1) - 1 - start;
  if (size === text.length) return start + column - 1;
  const before = EffectString.slice(0, column - 1)(text);
  return /[\ud800-\udbff]$/u.test(before) ? undefined : start + new TextEncoder().encode(before).byteLength;
}

/** What can follow a declaration on its last line, and what the search for the next code skips. */
const endSyntax = (comment: string, braces = false) => ({
  braces,
  ending: new RegExp(`(?:[^\\S\\n]+|[)\\]};${braces ? ',' : ''}]|${comment})*`, 'uy'),
  space: new RegExp(`(?:\\s+|${comment})*`, 'uy'),
});
const SLASH_COMMENT = String.raw`//[^\n]*|/\*[\s\S]*?\*/`;
const NO_COMMENTS = endSyntax('(?!)');
const languagesWith = (mark: keyof typeof LINE_COMMENT_LANGUAGES, syntax: typeof NO_COMMENTS) =>
  EffectArray.map(LINE_COMMENT_LANGUAGES[mark], language => [language, syntax] as const);
const END_SYNTAX: ReadonlyMap<string, typeof NO_COMMENTS> = new Map([
  ...languagesWith('//', endSyntax(SLASH_COMMENT, true)),
  // After other text, a `#` can be part of a word or an operator.
  ...languagesWith('#', endSyntax(String.raw`(?<=\s)#[^\n]*`)),
  ...languagesWith('--', endSyntax(String.raw`--(?!\[)[^\n]*`)),
  // Its blocks can use only indentation.
  ['scala', endSyntax(SLASH_COMMENT)],
]);
/**
 * The start of a line that continues the declaration above it, in a language with braces: a member access, the body of a
 * signature, an operator, or a comment without an end. A closing tag is not one.
 */
const CONTINUATION = /^(?:\.\S|\?(?!>)|[|&{]|=>|\/\*)/u;
/** More operators that continue the line above. In other languages these characters can start a statement. */
const SCRIPT_CONTINUATION = /^(?:\+(?!\+)|-(?!-)|[/%=<>])/u;
const SCRIPT_LANGUAGES = new Set(['javascript', 'typescript']);
/** The text after a declaration that the test of its end reads. */
const DECLARATION_TAIL_BYTES = 16_384;

/**
 * True when no code continues the declaration that ends at this span. An unclear end is false. Only closing characters
 * and a comment can follow on its last line. In a language with braces, a `;` or `,` there ends it. Without one, the next
 * line of code must not be indented deeper than its first line and, in a language with braces, must not start with a
 * continuation.
 */
function declarationEnds(source: CitedSpanSource, language: string, span: CitedSpan): boolean {
  const end = byteOffset(source, span.endLine, span.endColumn);
  if (end === undefined) return false;
  const tail = new TextDecoder().decode(source.bytes.subarray(end, end + DECLARATION_TAIL_BYTES));
  const {braces, ending, space} = END_SYNTAX.get(language) ?? NO_COMMENTS;
  const skip = (pattern: RegExp, at: number) => {
    pattern.lastIndex = at;
    return at + (pattern.exec(tail)?.[0].length ?? 0);
  };
  const lineEnd = skip(ending, 0);
  if (lineEnd < tail.length && tail[lineEnd] !== '\n') return false;
  if (braces && /^[^\S\n]*(?:[)\]}][^\S\n]*)*[;,]/u.test(tail)) return true;
  const next = skip(space, lineEnd);
  if (next === tail.length) return end + DECLARATION_TAIL_BYTES >= source.bytes.byteLength;
  const indent = (line: string) => /^[^\S\n]*/u.exec(line)?.[0] ?? '';
  const [line = ''] = EffectArray.takeRight(EffectString.split('\n')(EffectString.slice(0, next)(tail)), 1);
  const code = EffectString.slice(next)(tail);
  return (
    !(braces && CONTINUATION.test(code)) &&
    !(SCRIPT_LANGUAGES.has(language) && SCRIPT_CONTINUATION.test(code)) &&
    EffectString.startsWith(indent(line))(indent(source.lines[span.line - 1]))
  );
}

/** The bytes that one link, and all links of one brief, can hash. */
export const CITED_SPAN_LINK_BYTES = 64 * 1_048_576;
export const CITED_SPAN_BRIEF_BYTES = 256 * 1_048_576;
/** A small span costs more time than its bytes show, and a line that cannot hold the span also costs some. */
const MINIMUM_HASH_COST = 256;
const MINIMUM_LINE_COST = 64;
/** To decode a byte and to find its line takes as long as the hash of some bytes. */
const SOURCE_COST = 4;
/** The cost of a hash match with other code after it. */
const CONTINUED_COST = 4 * DECLARATION_TAIL_BYTES;
const YIELD_BYTES = 4 * 1_048_576;

/** The bytes that the links of one check can still hash together. */
export interface CitedSpanBudget {
  bytes: number;
}

/**
 * Where the cited text is in the file now: first at its stored lines, then at each other line with the same shape. Text
 * that goes on after the stored end is other text. `changed` is proof that no line holds it. `limit` means that the
 * search stopped before it had an answer.
 */
export const findCitedSpan = Effect.fn('citation.findSpan')(function* (
  source: CitedSpanSource | 'limit',
  target: MemoryCodeCitationSymbolTargetV1,
  budget: CitedSpanBudget = {bytes: Number.POSITIVE_INFINITY},
): Effect.fn.Return<CitedSpan | 'changed' | 'limit'> {
  if (source === 'limit') return 'limit';
  const {span} = target;
  const height = span.endLine - span.line;
  let remaining = CITED_SPAN_LINK_BYTES;
  let untilYield = YIELD_BYTES;
  // The first step, line 0, stands for the stored line.
  for (let step = 0; step <= source.lines.length - height; step += 1) {
    if (step === span.line) continue;
    const line = step === 0 ? span.line : step;
    const from = byteOffset(source, line, span.column);
    const to = byteOffset(source, line + height, span.endColumn);
    const fits = from !== undefined && to !== undefined && from <= to;
    const cost = fits ? Math.max(MINIMUM_HASH_COST, to - from) : MINIMUM_LINE_COST;
    if (cost > remaining || cost > budget.bytes) return 'limit';
    let used = cost;
    if (fits && sha256HexSync(source.bytes.subarray(from, to)) === target.fragmentHash.value) {
      const found = {...span, endLine: line + height, line};
      if (declarationEnds(source, target.language, found)) return found;
      used += CONTINUED_COST;
    }
    remaining -= used;
    budget.bytes -= used;
    untilYield -= used;
    if (untilYield <= 0) {
      untilYield = YIELD_BYTES;
      yield* Effect.yieldNow;
    }
  }
  return 'changed';
});

/** Why a search gave no answer. */
export const CITED_TEXT_UNKNOWN = {
  limit: 'the search for the function text did not finish',
  unreadable: 'the file is too large or is not text',
};

/** The searches in the bytes of one file. The first search prepares the file, and the same text is searched one time. */
export function citedTextSearch(bytes: Uint8Array) {
  let prepared: {readonly source: ReturnType<typeof citedSpanSource>} | undefined;
  const answers = new Map<string, Effect.Success<ReturnType<typeof findCitedSpan>>>();
  return Effect.fn('citation.searchText')(function* (target: MemoryCodeCitationV1['target']) {
    if (target.kind === 'file') return undefined;
    prepared ??= {source: citedSpanSource(bytes)};
    const {source} = prepared;
    if (source === undefined) return 'unreadable' as const;
    const key = JSON.stringify([target.language, target.fragmentHash.value, target.span]);
    const answer = answers.get(key) ?? (yield* findCitedSpan(source, target));
    answers.set(key, answer);
    return answer;
  });
}

/** The files that need a search when they changed. Without the graph, a link to a function follows its text. */
export const functionLinkPaths = (
  config: Pick<RuntimeConfig, 'codeGraph'>,
  memories: readonly {readonly record: Pick<MemoryRecord, 'metadata'>}[],
) =>
  new Set(
    EffectArray.flatMap(codeGraphEnabled(config) ? [] : memories, ({record}) =>
      EffectArray.flatMap(record.metadata.codeCitations ?? [], ({path, target}) =>
        target.kind === 'symbol' ? [path] : [],
      ),
    ),
  );

export const isCitedSpan = (found: CitedSpan | string | undefined): found is CitedSpan => Predicate.isObject(found);
