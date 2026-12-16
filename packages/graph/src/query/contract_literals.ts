import {Array as EffectArray, Effect, Option} from 'effect';
import * as EffectString from 'effect/String';
import type * as ts from 'typescript/ast';
import {GO_GRAMMAR, PYTHON_GRAMMAR, RUST_GRAMMAR} from '../languages/tree_sitter_assets.js';
import {createSourceLineIndex, sourcePositionAt} from '../languages/source_line_index.js';
import {TreeSitterRuntime} from '../tree_sitter/runtime.js';
import {isTypeScriptSource, readBundledTypeScriptSource} from '../typescript_runtime.js';
import type {CodeGraphSymbol} from '../types.js';

/** A distinctive literal in more top-level declarations than this is a convention of the file, not one contract. */
const DECLARATION_LIMIT = 3;
const LINK_LIMIT = 3;
const TOKEN = /[\p{L}\p{N}_-]{6,}/gu;
/** A marker such as `__VITE_ASSET__`, `x-request-id` or `fileUrl`; an ordinary word has no separator or inner capital. */
const DISTINCTIVE = /[\p{L}\p{N}][_-]+[\p{L}\p{N}]|\p{Ll}\p{Lu}/u;

const TREE_SITTER_STRINGS = {
  go: {asset: GO_GRAMMAR, types: ['interpreted_string_literal', 'raw_string_literal']},
  python: {asset: PYTHON_GRAMMAR, types: ['string_content']},
  rust: {asset: RUST_GRAMMAR, types: ['raw_string_literal', 'string_literal']},
} as const;

interface LiteralToken {
  readonly line: number;
  readonly text: string;
}

/** A changed and an unchanged exported declaration of one file that hold the same distinctive literal. */
export interface SharedLiteralLink {
  readonly literal: string;
  readonly changed: CodeGraphSymbol;
  readonly linked: CodeGraphSymbol;
}

function distinctiveTokens(source: string): readonly string[] {
  // An escape such as `\b` would join its letter to the next word.
  const text = EffectString.replace(/\\./gu, ' ')(source);
  return EffectArray.filter(
    EffectArray.map([...text.matchAll(TOKEN)], match => match[0]),
    token => DISTINCTIVE.test(token),
  );
}

function typeScriptLiterals(path: string, content: string): readonly {readonly start: number; readonly end: number}[] {
  const {file, ast} = readBundledTypeScriptSource(path, content);
  const literals: {readonly start: number; readonly end: number}[] = [];
  const visit = (node: ts.Node): void => {
    // A literal type names a value but does not produce or match one.
    if (ast.isLiteralTypeNode(node)) return;
    if (
      ast.isStringLiteral(node) ||
      ast.isNoSubstitutionTemplateLiteral(node) ||
      ast.isTemplateHead(node) ||
      ast.isTemplateMiddle(node) ||
      ast.isTemplateTail(node) ||
      ast.isRegularExpressionLiteral(node)
    )
      literals.push({start: node.getStart(file, false), end: node.end});
    node.forEachChild(visit);
  };
  visit(file);
  return literals;
}

const literalTokens = Effect.fn('codeGraph.contractLiterals.tokens')(function* (
  path: string,
  language: string,
  content: string,
) {
  const tokens = (literals: readonly {readonly start: number; readonly end: number}[]): readonly LiteralToken[] => {
    const index = createSourceLineIndex(content);
    return EffectArray.flatMap(literals, ({start, end}) =>
      EffectArray.map(distinctiveTokens(EffectString.slice(start, end)(content)), text => ({
        line: sourcePositionAt(index, start).line,
        text,
      })),
    );
  };
  if (isTypeScriptSource(path)) return yield* Effect.try(() => tokens(typeScriptLiterals(path, content)));
  if (language !== 'go' && language !== 'python' && language !== 'rust') return [];
  const {asset, types} = TREE_SITTER_STRINGS[language];
  const runtime = yield* TreeSitterRuntime;
  return yield* runtime.withParsedSource(asset, content, ({root}) =>
    tokens(
      EffectArray.flatMap(root.descendantsOfType([...types]), node =>
        // A docstring is prose.
        node === null || (node.type === 'string_content' && node.parent?.parent?.type === 'expression_statement')
          ? []
          : [{start: node.startIndex, end: node.endIndex}],
      ),
    ),
  );
});

const isTopLevel = (symbol: CodeGraphSymbol) => !/[.#:]/u.test(symbol.qualifiedName);

/**
 * Unchanged exported declarations that share a distinctive literal with a changed declaration of the same file, for
 * example a pattern that matches the text a changed function writes. The equal literal is the whole evidence: it does
 * not prove that one declaration reads what the other writes.
 */
export const readSharedLiteralLinks = Effect.fn('codeGraph.contractLiterals.links')(function* (input: {
  readonly changedIds: ReadonlySet<string>;
  readonly content: string;
  readonly declarations: readonly CodeGraphSymbol[];
  readonly language: string;
  readonly path: string;
}) {
  const declarations = EffectArray.filter(
    input.declarations,
    symbol => isTopLevel(symbol) && !['module', 'rationale'].includes(symbol.kind),
  );
  const spans = (symbol: CodeGraphSymbol, line: number) => symbol.span.line <= line && symbol.span.endLine >= line;
  const changedLines = EffectArray.filter(input.declarations, symbol => input.changedIds.has(symbol.id));
  const isChanged = (symbol: CodeGraphSymbol) =>
    input.changedIds.has(symbol.id) || EffectArray.some(changedLines, changed => spans(symbol, changed.span.line));
  const changed = EffectArray.filter(declarations, isChanged);
  const unchanged = EffectArray.filter(declarations, symbol => symbol.exported && !isChanged(symbol));
  if (changed.length === 0 || unchanged.length === 0) return [];
  const tokens = yield* literalTokens(input.path, input.language, input.content).pipe(
    Effect.option,
    Effect.map(Option.getOrElse((): readonly LiteralToken[] => [])),
  );
  const holders = new Map<string, Set<CodeGraphSymbol>>();
  for (const {line, text} of tokens)
    for (const symbol of declarations)
      if (spans(symbol, line)) {
        const known = holders.get(text);
        if (known === undefined) holders.set(text, new Set([symbol]));
        else known.add(symbol);
      }
  const links: SharedLiteralLink[] = [];
  for (const [literal, symbols] of holders) {
    if (symbols.size < 2 || symbols.size > DECLARATION_LIMIT) continue;
    const source = EffectArray.findFirst(changed, symbol => symbols.has(symbol));
    if (Option.isNone(source)) continue;
    for (const linked of unchanged)
      if (symbols.has(linked) && !EffectArray.some(links, link => link.linked === linked))
        links.push({changed: source.value, linked, literal});
  }
  return EffectArray.take(links, LINK_LIMIT);
});
