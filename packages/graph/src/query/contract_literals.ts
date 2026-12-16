import {Array as EffectArray, Effect, Option} from 'effect';
import * as EffectString from 'effect/String';
import type * as ts from 'typescript/ast';
import type {Node as TreeSitterNode} from 'web-tree-sitter';
import {GO_GRAMMAR, PYTHON_GRAMMAR, RUST_GRAMMAR} from '../languages/tree_sitter_assets.js';
import {createSourceLineIndex, sourcePositionAt} from '../languages/source_line_index.js';
import {TreeSitterRuntime} from '../tree_sitter/runtime.js';
import {isTypeScriptSource, readBundledTypeScriptSource} from '../typescript_runtime.js';
import type {CodeGraphSymbol} from '../types.js';
import {isTopLevelDeclaration} from './value_uses.js';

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

/** Calls that read their string argument as a pattern: `re.compile`, `regexp.MustCompile`, `Regex::new`. */
const TREE_SITTER_PATTERN_CALL = /^(?:re\.\w+|regexp\.\w+|(?:\w+::)*Regex(?:Builder|Set)?::new)$/u;

interface Literal {
  readonly start: number;
  readonly end: number;
  /** The literal is a regular expression, so it matches text instead of producing it. */
  readonly pattern: boolean;
}

interface LiteralToken {
  readonly pattern: boolean;
  readonly line: number;
  readonly text: string;
}

/**
 * A changed and an unchanged exported declaration of one file that hold the same distinctive literal, one of them in a
 * regular expression and the other in a string.
 */
export interface SharedLiteralLink {
  readonly literal: string;
  readonly changed: CodeGraphSymbol;
  readonly linked: CodeGraphSymbol;
}

function distinctiveTokens(source: string, pattern: boolean): readonly string[] {
  // An escape such as `\b` would join its letter to the next word.
  const unescaped = EffectString.replace(/\\./gu, ' ')(source);
  // A character class such as `[A-Za-z]` names no text.
  const text = pattern ? EffectString.replace(/\[[^\]]*\]/gu, ' ')(unescaped) : unescaped;
  return EffectArray.filter(
    EffectArray.map([...EffectString.matchAll(TOKEN)(text)], match => match[0]),
    token => DISTINCTIVE.test(token),
  );
}

function typeScriptLiterals(path: string, content: string): readonly Literal[] {
  const {file, ast} = readBundledTypeScriptSource(path, content);
  const literals: Literal[] = [];
  const visit = (node: ts.Node, inPattern: boolean): void => {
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
      literals.push({
        start: node.getStart(file, false),
        end: node.end,
        pattern: inPattern || ast.isRegularExpressionLiteral(node),
      });
    const pattern =
      inPattern ||
      ((ast.isNewExpression(node) || ast.isCallExpression(node)) &&
        ast.isIdentifier(node.expression) &&
        node.expression.text === 'RegExp');
    node.forEachChild(child => visit(child, pattern));
  };
  visit(file, false);
  return literals;
}

function inPatternCall(node: TreeSitterNode): boolean {
  for (let current = node.parent; current !== null; current = current.parent) {
    if (current.type !== 'call' && current.type !== 'call_expression') continue;
    return TREE_SITTER_PATTERN_CALL.test(current.childForFieldName('function')?.text ?? '');
  }
  return false;
}

const literalTokens = Effect.fn('codeGraph.contractLiterals.tokens')(function* (
  path: string,
  language: string,
  content: string,
) {
  const tokens = (literals: readonly Literal[]): readonly LiteralToken[] => {
    const index = createSourceLineIndex(content);
    return EffectArray.flatMap(literals, ({start, end, pattern}) =>
      EffectArray.map(distinctiveTokens(EffectString.slice(start, end)(content), pattern), text => ({
        pattern,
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
          : [{start: node.startIndex, end: node.endIndex, pattern: inPatternCall(node)}],
      ),
    ),
  );
});

/**
 * Unchanged exported declarations that share a distinctive literal with a changed declaration of the same file, for
 * example a pattern that matches the text a changed function writes. One side must be a regular expression and the other
 * a string: two equal strings are most often a shared tag or error code. The equal literal is the whole evidence: it
 * does not prove that one declaration reads what the other writes.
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
    symbol => isTopLevelDeclaration(symbol) && !['module', 'rationale'].includes(symbol.kind),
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
  // For each literal, its declarations with how each holds it: in a pattern, in a string, or both.
  const holders = new Map<string, Map<CodeGraphSymbol, Set<boolean>>>();
  for (const {line, pattern, text} of tokens)
    for (const symbol of declarations)
      if (spans(symbol, line)) {
        const known = holders.get(text) ?? new Map<CodeGraphSymbol, Set<boolean>>();
        holders.set(text, known.set(symbol, (known.get(symbol) ?? new Set()).add(pattern)));
      }
  const links: SharedLiteralLink[] = [];
  for (const [literal, held] of holders) {
    if (held.size < 2 || held.size > DECLARATION_LIMIT) continue;
    for (const linked of unchanged) {
      const linkedForms = held.get(linked);
      if (linkedForms === undefined || EffectArray.some(links, link => link.linked === linked)) continue;
      const source = EffectArray.findFirst(changed, symbol =>
        EffectArray.some([...(held.get(symbol) ?? [])], pattern => linkedForms.has(!pattern)),
      );
      if (Option.isSome(source)) links.push({changed: source.value, linked, literal});
    }
  }
  return EffectArray.take(links, LINK_LIMIT);
});
