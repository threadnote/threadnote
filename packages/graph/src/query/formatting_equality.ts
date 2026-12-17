import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import type bundled from 'typescript-compiler';
import {readBundledTypeScriptSource} from '../typescript_runtime.js';

/** Character offsets of full source lines, with the line break after the last one if the text has it. */
export interface SourceRegion {
  readonly start: number;
  readonly end: number;
}

/** What a formatter can add, remove or replace. White space inside a literal is checked later, on the nodes. */
const FORMATTING_CHARACTERS = /[\s'"\\;,()|&]+/gu;

/**
 * The text between two tokens, such as a comment, without indentation. A line break stays, because it can decide what a
 * comment belongs to.
 */
const betweenTokens = (text: string) => {
  const lines = EffectArray.map(EffectString.split('\n')(text), EffectString.trim);
  return EffectString.replace(/\n+/gu, '\n')(EffectArray.join(lines, '\n'));
};

/**
 * The nodes and tokens of a region as one text, without what only a formatter decides. Text that is in no token, such
 * as a comment, is added at its place.
 */
function describeRegion({ast, file}: BundledSource, {end, start}: SourceRegion): string {
  const {SyntaxKind} = ast;
  const nodes: string[] = [];
  let position = start;
  const readUntil = (next: number) => {
    const text = EffectString.slice(position, next)(file.text);
    if (EffectString.trim(text) !== '') nodes.push(`text:${betweenTokens(text)}`);
    position = Math.max(position, next);
  };
  const isFormatting = ({kind}: bundled.Node, parent: bundled.Node) => {
    if (kind === SyntaxKind.SemicolonToken) return !ast.isForStatement(parent);
    // The elements of a list are nodes, also an array hole. Only the comma operator is in a binary expression.
    if (kind === SyntaxKind.CommaToken) return !ast.isBinaryExpression(parent);
    if (kind === SyntaxKind.BarToken || kind === SyntaxKind.AmpersandToken)
      return parent.kind === SyntaxKind.SyntaxList;
    return (kind === SyntaxKind.OpenParenToken || kind === SyntaxKind.CloseParenToken) && ast.isArrowFunction(parent);
  };
  const visit = (node: bundled.Node, parent: bundled.Node) => {
    if (node.end <= start || node.pos >= end || ast.isJSDoc(node) || node.kind === SyntaxKind.EndOfFileToken) return;
    // The white space before JSX text is a part of the text.
    const from = ast.isJsxText(node) ? node.pos : node.getStart(file);
    if (from >= end) return;
    const children = node.getChildren(file);
    if (children.length > 0) {
      nodes.push(`${node.kind}(`);
      for (const child of children) visit(child, node);
      nodes.push(')');
      return;
    }
    readUntil(from);
    position = Math.max(position, Math.min(node.end, end));
    const text = EffectString.slice(Math.max(from, start), Math.min(node.end, end))(file.text);
    if (isFormatting(node, parent) || (ast.isJsxText(node) && /^[ \t]*\n[ \t\n]*$/u.test(text))) return;
    const whole = from >= start && node.end <= end;
    nodes.push(`${node.kind}:${JSON.stringify(whole && ast.isStringLiteral(node) ? node.text : text)}`);
  };
  visit(file, file);
  // The last line of a file can have no line break.
  readUntil(start + EffectString.trimEnd(EffectString.slice(start, end)(file.text)).length);
  return JSON.stringify(nodes);
}

interface BundledSource {
  readonly ast: typeof bundled;
  readonly file: bundled.SourceFile;
}

const parse = (path: string, text: string) =>
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The bundled compiler made these nodes; only its own types have `getChildren`.
  readBundledTypeScriptSource(path, text) as unknown as BundledSource;

/**
 * Compare regions of two texts of one TypeScript or JavaScript file that parses. The result is true only when a
 * formatter can make the whole difference: white space, quotes, optional semicolons, trailing commas, a leading `|` or
 * `&` of a type, and parentheses around arrow function parameters. A changed or moved comment is a difference. Each
 * text is parsed at most once, and only when the regions are equal without those characters, so a real edit almost
 * never costs a parse. In doubt the result is false.
 */
export function formattingComparison(path: string, before: string, after: string) {
  let sources: {readonly before: BundledSource; readonly after: BundledSource} | undefined;
  // Many declarations can share one long line.
  const known = new Map<string, boolean>();
  const compare = (old: SourceRegion, now: SourceRegion) => {
    const strip = (text: string, {end, start}: SourceRegion) =>
      EffectString.replace(FORMATTING_CHARACTERS, '')(EffectString.slice(start, end)(text));
    if (strip(before, old) !== strip(after, now)) return false;
    try {
      sources ??= {after: parse(path, after), before: parse(path, before)};
      return describeRegion(sources.before, old) === describeRegion(sources.after, now);
    } catch {
      return false;
    }
  };
  return (old: SourceRegion, now: SourceRegion): boolean => {
    const key = `${old.start}:${old.end}:${now.start}:${now.end}`;
    const result = known.get(key) ?? compare(old, now);
    known.set(key, result);
    return result;
  };
}
