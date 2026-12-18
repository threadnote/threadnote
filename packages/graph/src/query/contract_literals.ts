import {Array as EffectArray, Effect, Option} from 'effect';
import * as EffectString from 'effect/String';
import type * as ts from 'typescript/ast';
import {createSourceLineIndex, sourcePositionAt} from '../languages/source_line_index.js';
import {isTypeScriptSource, readBundledTypeScriptSource} from '../typescript_runtime.js';
import type {CodeGraphSymbol} from '../types.js';
import {declarationKey} from './changed_declarations.js';
import {isTopLevelDeclaration} from './value_uses.js';

/** A distinctive literal in more top-level declarations than this is a convention of the file, not one contract. */
const DECLARATION_LIMIT = 3;
/** Distinctive tokens read from one file; later ones give no link. */
const TOKEN_LIMIT = 5_000;
const TOKEN = /[\p{L}\p{N}_-]{6,}/gu;
/** A marker such as `__VITE_ASSET__`, `x-request-id` or `fileUrl`; an ordinary word has no separator or inner capital. */
const DISTINCTIVE = /[\p{L}\p{N}][_-]+[\p{L}\p{N}]|\p{Ll}\p{Lu}/u;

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
  /** The value of `linked` is a regular expression, not a function or an object that contains one. */
  readonly linkedIsPattern: boolean;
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

const isRegExpCall = (ast: typeof ts, node: ts.Node) =>
  (ast.isNewExpression(node) || ast.isCallExpression(node)) &&
  ast.isIdentifier(node.expression) &&
  node.expression.text === 'RegExp';

/** The names of the top-level constants and variables whose value is a regular expression. */
function patternNames(ast: typeof ts, file: ts.SourceFile): ReadonlySet<string> {
  const names = new Set<string>();
  for (const statement of file.statements) {
    if (!ast.isVariableStatement(statement)) continue;
    for (const {initializer, name} of statement.declarationList.declarations)
      if (
        ast.isIdentifier(name) &&
        initializer !== undefined &&
        (ast.isRegularExpressionLiteral(initializer) || isRegExpCall(ast, initializer))
      )
        names.add(name.text);
  }
  return names;
}

function typeScriptLiterals(ast: typeof ts, file: ts.SourceFile): readonly Literal[] {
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
    const pattern = inPattern || isRegExpCall(ast, node);
    node.forEachChild(child => visit(child, pattern));
  };
  visit(file, false);
  return literals;
}

interface FileLiterals {
  readonly patterns: ReadonlySet<string>;
  readonly tokens: readonly LiteralToken[];
}

function readLiterals(path: string, content: string): FileLiterals {
  const {file, ast} = readBundledTypeScriptSource(path, content);
  return {patterns: patternNames(ast, file), tokens: literalTokens(content, typeScriptLiterals(ast, file))};
}

function literalTokens(content: string, literals: readonly Literal[]): readonly LiteralToken[] {
  const index = createSourceLineIndex(content);
  const tokens: LiteralToken[] = [];
  for (const {start, end, pattern} of literals) {
    for (const text of distinctiveTokens(EffectString.slice(start, end)(content), pattern)) {
      if (tokens.length >= TOKEN_LIMIT) return tokens;
      tokens.push({pattern, line: sourcePositionAt(index, start).line, text});
    }
  }
  return tokens;
}

/**
 * Unchanged exported declarations that share a distinctive literal with a changed declaration of the same TypeScript or
 * JavaScript file, for example a pattern that matches the text a changed function writes. One side must be a regular
 * expression and the other a string: two equal strings are most often a shared tag or error code. The equal literal is
 * the whole evidence: it does not prove that one declaration reads what the other writes.
 */
export const readSharedLiteralLinks = Effect.fn('codeGraph.contractLiterals.links')(function* (input: {
  readonly changed: readonly CodeGraphSymbol[];
  /** Current content of the file and its declarations. */
  readonly content: string;
  readonly declarations: readonly CodeGraphSymbol[];
  readonly path: string;
}) {
  if (!isTypeScriptSource(input.path)) return [];
  const changedKeys = new Set(EffectArray.map(input.changed, declarationKey));
  const isChanged = (symbol: CodeGraphSymbol) => changedKeys.has(declarationKey(symbol));
  const declarations = EffectArray.filter(input.declarations, isTopLevelDeclaration);
  const changed = EffectArray.filter(declarations, isChanged);
  const unchanged = EffectArray.filter(declarations, symbol => symbol.exported && !isChanged(symbol));
  if (changed.length === 0 || unchanged.length === 0) return [];
  // The scan is synchronous; yielding before each file lets the request deadline interrupt it.
  yield* Effect.yieldNow;
  const {patterns, tokens} = yield* Effect.try(() => readLiterals(input.path, input.content)).pipe(
    Effect.orElseSucceed((): FileLiterals => ({patterns: new Set(), tokens: []})),
  );
  // For each literal, its declarations with how each holds it: in a pattern, in a string, or both.
  const holders = new Map<string, Map<CodeGraphSymbol, Set<boolean>>>();
  for (const {line, pattern, text} of tokens)
    for (const symbol of declarations)
      if (symbol.span.line <= line && symbol.span.endLine >= line) {
        const known = holders.get(text) ?? new Map<CodeGraphSymbol, Set<boolean>>();
        holders.set(text, known.set(symbol, (known.get(symbol) ?? new Set()).add(pattern)));
      }
  const links: SharedLiteralLink[] = [];
  const linkedSymbols = new Set<CodeGraphSymbol>();
  for (const [literal, held] of holders) {
    if (held.size < 2 || held.size > DECLARATION_LIMIT) continue;
    for (const [linked, linkedForms] of held) {
      if (!linked.exported || isChanged(linked) || linkedSymbols.has(linked)) continue;
      const source = EffectArray.findFirst(
        [...held],
        ([symbol, forms]) => isChanged(symbol) && EffectArray.some([...forms], pattern => linkedForms.has(!pattern)),
      );
      if (Option.isNone(source)) continue;
      linkedSymbols.add(linked);
      links.push({changed: source.value[0], linked, linkedIsPattern: patterns.has(linked.name), literal});
    }
  }
  return links;
});
