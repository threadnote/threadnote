/**
 * Links to one function without a code graph. A reference `path#name` names a declaration of a file. Capture finds it
 * with the parser of that one file; a later check finds the same text again without a parser.
 */
import {Array as EffectArray, Effect, FileSystem, Option, Path, Predicate} from 'effect';
import * as EffectString from 'effect/String';
import {
  CODE_GRAPH_SOURCE_SPAN_CANONICALIZATION_V1,
  createCodeGraphSourceSpanCanonicalizer,
} from '@threadnote/graph/citation/primitives';
import {
  inspectContainedStableRegularFile,
  readBoundedContainedStableRegularFile,
} from '@threadnote/graph/inventory/contained_file';
import {decodeUtf8} from '@threadnote/graph/inventory/content';
import {BUILTIN_LANGUAGE_PACK_REGISTRY, CodeGraphLanguagePackRegistry} from '@threadnote/graph/languages/registry';
import {contractDeclarations, reportsSyntaxError} from '@threadnote/graph/query/changed_declarations';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import type {CodeGraphSymbol} from '@threadnote/graph/types';
import {isTypeScriptSource} from '@threadnote/graph/typescript_runtime';
import type {MemoryCodeCitationSymbolTargetV1} from '@threadnote/memory/code/citation';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {extractHistoricalCitationFacts} from './evidence_excerpt.js';

/** The largest file that a citation reads. */
export const CITED_SOURCE_MAXIMUM_BYTES = 4 * 1_048_576;

const isRegularFile = Effect.fn('citation.isRegularFile')(function* (root: string, relative: string) {
  return yield* inspectContainedStableRegularFile(yield* FileSystem.FileSystem, yield* Path.Path, root, relative).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
});

export interface DeclarationRef {
  readonly name: string;
  readonly path: string;
}

/** Each way to read a reference as `path#name`, from the last `#` to the first. */
function declarationSplits(ref: string): readonly DeclarationRef[] {
  const parts = EffectString.split('#')(ref);
  return EffectArray.flatMap(parts, (_, index) => {
    const at = parts.length - 1 - index;
    return at === 0
      ? []
      : [
          {
            name: EffectArray.join(EffectArray.drop(parts, at), '#'),
            path: EffectArray.join(EffectArray.take(parts, at), '#'),
          },
        ];
  });
}

/** The file and the declaration name of a reference. The path is only a guess when `found` is false. */
export const splitDeclarationRef = Effect.fn('citation.splitDeclarationRef')(function* (root: string, ref: string) {
  const splits = declarationSplits(ref);
  for (const split of splits) if (yield* isRegularFile(root, split.path)) return {...split, found: true};
  return {...(splits[0] ?? {name: '', path: ref}), found: false};
});

/**
 * The paths that each reference of a read can mean, the best one first. A file with the exact name wins, also when its
 * name contains `#`. A reference to no file keeps both readings, so memories of a deleted file stay reachable.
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
      return found ? [path] : [ref, path];
    }),
  );
});

export interface DeclarationSource {
  readonly declarations: readonly CodeGraphSymbol[];
  readonly text: string;
}

const canonicalText = EffectString.replace(/\r\n|\r|\u2028|\u2029/gu, '\n');

/** The declarations of one file from its parser. Undefined when the file cannot be read or does not parse in full. */
export const readDeclarationSource = Effect.fn('citation.readDeclarationSource')(function* (
  root: string,
  relative: string,
  threadnoteHome: string,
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
  const bytes = yield* readBoundedContainedStableRegularFile(
    yield* FileSystem.FileSystem,
    yield* Path.Path,
    root,
    relative,
    CITED_SOURCE_MAXIMUM_BYTES,
  ).pipe(Effect.orElseSucceed(() => undefined));
  const text = bytes === undefined ? undefined : decodeUtf8(bytes);
  if (bytes === undefined || text === undefined) return undefined;
  const facts = yield* extractHistoricalCitationFacts(
    {
      blobId: '',
      content: text,
      contentHash: sha256HexSync(bytes),
      language: matched.value.language,
      mode: '100644',
      path: relative,
      size: bytes.byteLength,
      source: 'worktree',
    },
    bytes,
    threadnoteHome,
  ).pipe(
    Effect.provideService(CodeGraphLanguagePackRegistry, packs),
    Effect.orElseSucceed(() => undefined),
  );
  if (facts === undefined || reportsSyntaxError(relative, facts.diagnostics)) return undefined;
  const source: DeclarationSource = {declarations: contractDeclarations(facts.symbols), text};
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
  const {endOffset, sha256, text} = result.fragment;
  // Some grammars give the signature and the body separately. A link to the signature alone would miss each edit.
  if (/^\s*(?:async\*?|sync\*)?\s*(?:\{|=>)/u.test(EffectString.slice(endOffset)(source.text)))
    return 'its body cannot be read';
  const file = canonicalText(source.text);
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
  const text = canonicalText(content);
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

/** The bytes that one link, and all links of one brief, can hash. */
export const CITED_SPAN_LINK_BYTES = 64 * 1_048_576;
export const CITED_SPAN_BRIEF_BYTES = 256 * 1_048_576;
/** A small span costs more time than its bytes show, and a line that cannot hold the span also costs some. */
const MINIMUM_HASH_COST = 256;
const MINIMUM_LINE_COST = 64;
/** To decode a byte and to find its line takes as long as the hash of some bytes. */
const SOURCE_COST = 4;
const YIELD_BYTES = 4 * 1_048_576;

/** The bytes that the links of one check can still hash together. */
export interface CitedSpanBudget {
  bytes: number;
}

/**
 * Where the cited text is in the file now: first at its stored lines, then at each other line with the same shape.
 * `changed` is proof that no line holds it. `limit` means that the search stopped before it had an answer.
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
    remaining -= cost;
    budget.bytes -= cost;
    if (fits && sha256HexSync(source.bytes.subarray(from, to)) === target.fragmentHash.value)
      return {...span, endLine: line + height, line};
    untilYield -= cost;
    if (untilYield <= 0) {
      untilYield = YIELD_BYTES;
      yield* Effect.yieldNow;
    }
  }
  return 'changed';
});

/** The search in the bytes of one file. A file that is too large or is not text gives no answer. */
export const searchCitedText = (bytes: Uint8Array, target: MemoryCodeCitationSymbolTargetV1) =>
  findCitedSpan(citedSpanSource(bytes) ?? 'limit', target);

export const isCitedSpan = (found: CitedSpan | 'changed' | 'limit' | undefined): found is CitedSpan =>
  Predicate.isObject(found);
