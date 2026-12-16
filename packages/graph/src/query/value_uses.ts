import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {escapeRegExp} from '@threadnote/platform/glob';
import type * as ts from 'typescript/ast';
import type {Node as TreeSitterNode} from 'web-tree-sitter';
import type {CodeGraphSymbol} from '../types.js';

/** One place where a file uses a target name as a value: an argument, a receiver, a stored or returned reference. */
export interface CodeValueUse {
  /** The target name; a TypeScript import alias is mapped back to it. */
  readonly name: string;
  readonly start: number;
  readonly end: number;
  /** Start of the call that takes the name as a direct argument. */
  readonly callStart?: number;
}

type TreeSitterLanguage = 'go' | 'python' | 'rust';

/** Spelled target names checked in one Go, Python or Rust file; more matches leave the file unscanned. */
const VALUE_MATCH_LIMIT = 256;

export const TREE_SITTER_CALL_TYPES: Readonly<Record<TreeSitterLanguage, ReadonlySet<string>>> = {
  go: new Set(['call_expression', 'composite_literal']),
  python: new Set(['call']),
  rust: new Set(['call_expression', 'macro_invocation', 'struct_expression']),
};

/**
 * Node types that bind a new local name, with the fields that hold the name; `*` is any direct child. A name bound by a
 * parameter or an inner variable shadows the target inside the nearest enclosing scope node.
 */
const TREE_SITTER_BINDINGS: Readonly<Record<TreeSitterLanguage, Readonly<Record<string, readonly string[]>>>> = {
  go: {
    parameter_declaration: ['name'],
    variadic_parameter_declaration: ['name'],
    range_clause: ['left'],
    short_var_declaration: ['left'],
    var_spec: ['name'],
    const_spec: ['name'],
  },
  python: {
    assignment: ['left'],
    default_parameter: ['name'],
    dictionary_splat_pattern: ['*'],
    for_in_clause: ['left'],
    for_statement: ['left'],
    lambda_parameters: ['*'],
    list_splat_pattern: ['*'],
    parameters: ['*'],
    typed_default_parameter: ['name'],
    typed_parameter: ['*'],
  },
  rust: {closure_parameters: ['*'], let_declaration: ['pattern'], parameter: ['pattern']},
};
const TREE_SITTER_NAME_LISTS = new Set(['expression_list', 'list_pattern', 'pattern_list', 'tuple_pattern']);
const TREE_SITTER_SCOPES: Readonly<Record<TreeSitterLanguage, ReadonlySet<string>>> = {
  go: new Set(['block', 'for_statement', 'func_literal', 'function_declaration', 'if_statement', 'method_declaration']),
  python: new Set([
    'dictionary_comprehension',
    'function_definition',
    'generator_expression',
    'lambda',
    'list_comprehension',
    'set_comprehension',
  ]),
  rust: new Set(['block', 'closure_expression', 'function_item']),
};

const climb = (node: TreeSitterNode | null, accept: (node: TreeSitterNode) => boolean): TreeSitterNode | undefined => {
  let current = node;
  while (current !== null && !accept(current)) current = current.parent;
  return current ?? undefined;
};

/** The scope that a name bound by this node shadows, `null` for a file-level binding, or undefined for no binding. */
function treeSitterBindingScope(language: TreeSitterLanguage, node: TreeSitterNode): TreeSitterNode | null | undefined {
  let bound = node;
  while (bound.parent !== null && TREE_SITTER_NAME_LISTS.has(bound.parent.type)) bound = bound.parent;
  const holder = bound.parent;
  if (holder === null) return undefined;
  const fields = TREE_SITTER_BINDINGS[language][holder.type];
  const binds =
    fields !== undefined &&
    EffectArray.some(
      fields,
      field =>
        field === '*' || EffectArray.some(holder.childrenForFieldName(field), child => child?.equals(bound) === true),
    );
  if (!binds) return undefined;
  return climb(holder, ancestor => TREE_SITTER_SCOPES[language].has(ancestor.type)) ?? null;
}

function isCallee(language: TreeSitterLanguage, call: TreeSitterNode, node: TreeSitterNode): boolean {
  const callee =
    call.childForFieldName('function') ??
    call.childForFieldName('macro') ??
    call.childForFieldName('type') ??
    call.childForFieldName('name');
  if (callee === null) return false;
  if (callee.equals(node)) return true;
  return (
    language === 'go' && callee.type === 'parenthesized_expression' && callee.namedChildren[0]?.equals(node) === true
  );
}

function treeSitterValueReference(language: TreeSitterLanguage, node: TreeSitterNode): boolean {
  const parent = node.parent;
  if (parent === null) return false;
  for (let ancestor: TreeSitterNode | null = parent; ancestor !== null; ancestor = ancestor.parent) {
    if (
      ancestor.type === 'import_statement' ||
      ancestor.type === 'import_from_statement' ||
      ancestor.type === 'import_spec' ||
      ancestor.type === 'use_declaration' ||
      ancestor.type === 'token_tree'
    )
      return false;
  }
  const field = (name: string) => parent.childForFieldName(name);
  const isField = (name: string) => field(name)?.equals(node) === true;
  const calledThrough = (callee: TreeSitterNode) => {
    const grand = callee.parent;
    return grand !== null && TREE_SITTER_CALL_TYPES[language].has(grand.type) && isCallee(language, grand, callee);
  };
  if (TREE_SITTER_CALL_TYPES[language].has(parent.type) && isCallee(language, parent, node)) return false;
  if (
    [
      'function_definition',
      'class_definition',
      'function_declaration',
      'method_declaration',
      'function_item',
      'struct_item',
      'const_item',
      'static_item',
      'keyword_argument',
    ].includes(parent.type) &&
    isField('name')
  )
    return false;
  // A member name: called through its owner is a call; otherwise it names another object's member.
  if (parent.type === 'attribute' && isField('attribute')) return false;
  if (parent.type === 'selector_expression' && isField('field')) return false;
  if (parent.type === 'scoped_identifier' && isField('name')) return !calledThrough(parent);
  return true;
}

/** Offsets where a name is spelled as a whole identifier, at most the limit plus one so that overflow is visible. */
function nameOffsets(content: string, names: ReadonlySet<string>, limit: number) {
  const offsets: {readonly name: string; readonly offset: number}[] = [];
  for (const name of names) {
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}_$])${escapeRegExp(name)}(?![\\p{L}\\p{N}_$])`, 'gu');
    for (let match = pattern.exec(content); match !== null; match = pattern.exec(content)) {
      offsets.push({name, offset: match.index});
      if (offsets.length > limit) return offsets;
    }
  }
  return offsets;
}

interface Shadow {
  readonly name: string;
  readonly start: number;
  readonly end: number;
}

const unshadowed = (uses: readonly (CodeValueUse & {readonly local: string})[], shadows: readonly Shadow[]) =>
  EffectArray.flatMap(uses, ({local, ...use}): readonly CodeValueUse[] =>
    EffectArray.some(shadows, shadow => shadow.name === local && shadow.start <= use.start && use.end <= shadow.end)
      ? []
      : [use],
  );

/** Value uses of the names in a parsed Go, Python or Rust file. `complete` is false past the match bound. */
export function treeSitterValueUses(
  language: TreeSitterLanguage,
  root: TreeSitterNode,
  content: string,
  names: ReadonlySet<string>,
): {readonly complete: boolean; readonly uses: readonly CodeValueUse[]} {
  const matches = nameOffsets(content, names, VALUE_MATCH_LIMIT);
  const uses: (CodeValueUse & {readonly local: string})[] = [];
  const shadows: Shadow[] = [];
  for (const {name, offset} of EffectArray.take(matches, VALUE_MATCH_LIMIT)) {
    const node = root.descendantForIndex(offset, offset + name.length - 1);
    if (node === null || node.type !== 'identifier' || node.startIndex !== offset || node.text !== name) continue;
    const scope = treeSitterBindingScope(language, node);
    if (scope === undefined) {
      if (!treeSitterValueReference(language, node)) continue;
      const list = node.parent;
      const call = list !== null && /^arguments?(?:_list)?$/u.test(list.type) ? list.parent : null;
      uses.push({
        end: node.endIndex,
        local: name,
        name,
        start: node.startIndex,
        ...(call === null ? {} : {callStart: call.startIndex}),
      });
    } else if (scope !== null) shadows.push({end: scope.endIndex, name, start: scope.startIndex});
  }
  return {complete: matches.length <= VALUE_MATCH_LIMIT, uses: unshadowed(uses, shadows)};
}

const isTypeScriptScope = (ast: typeof ts, node: ts.Node) =>
  ast.isBlock(node) ||
  ast.isCaseBlock(node) ||
  ast.isCatchClause(node) ||
  ast.isForStatement(node) ||
  ast.isForInStatement(node) ||
  ast.isForOfStatement(node) ||
  ast.isModuleBlock(node) ||
  ast.isSourceFile(node) ||
  // Function-like nodes are the nodes with a parameter list.
  'parameters' in node;

/** True for a name that is declared, named in a type, or a member, label or attribute name, and not used as a value. */
function typeScriptNameOnly(ast: typeof ts, node: ts.Identifier): boolean {
  const parent = node.parent;
  if (ast.isShorthandPropertyAssignment(parent)) return false;
  const named = parent as ts.Node & {
    readonly name?: ts.Node;
    readonly propertyName?: ts.Node;
    readonly label?: ts.Node;
  };
  return (
    named.name === node ||
    named.propertyName === node ||
    named.label === node ||
    ast.isTypeReferenceNode(parent) ||
    ast.isExpressionWithTypeArguments(parent) ||
    ast.isTypeQueryNode(parent) ||
    ast.isTypePredicateNode(parent) ||
    ast.isQualifiedName(parent) ||
    ast.isExportSpecifier(parent) ||
    ast.isJsxClosingElement(parent)
  );
}

/** The scope in which this declared name shadows the target, or undefined for a use or a file-level declaration. */
function typeScriptShadowScope(ast: typeof ts, node: ts.Identifier): ts.Node | undefined {
  let declaration: ts.Node = node.parent;
  if (ast.isBindingElement(declaration) && declaration.name !== node) return undefined;
  while (
    ast.isBindingElement(declaration) ||
    ast.isObjectBindingPattern(declaration) ||
    ast.isArrayBindingPattern(declaration)
  )
    declaration = declaration.parent;
  const binds =
    ast.isBindingElement(node.parent) ||
    ((ast.isParameterDeclaration(declaration) ||
      ast.isVariableDeclaration(declaration) ||
      ast.isFunctionDeclaration(declaration) ||
      ast.isClassDeclaration(declaration)) &&
      declaration.name === node);
  if (!binds) return undefined;
  let scope: ts.Node | undefined = declaration.parent;
  while (scope !== undefined && !isTypeScriptScope(ast, scope)) scope = scope.parent;
  return scope === undefined || ast.isSourceFile(scope) ? undefined : scope;
}

/**
 * Collect value uses of the names while a TypeScript or JavaScript file is visited. Import aliases are read first, so
 * `import {a as b}` reports the uses of `b` as uses of `a`.
 */
export function typeScriptValueUseCollector(ast: typeof ts, file: ts.SourceFile, names: ReadonlySet<string>) {
  const targets = new Map<string, string>(EffectArray.map([...names], name => [name, name] as const));
  for (const statement of file.statements) {
    if (!ast.isImportDeclaration(statement)) continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings === undefined || !ast.isNamedImports(bindings)) continue;
    for (const element of bindings.elements)
      if (element.propertyName !== undefined && names.has(element.propertyName.text)) {
        targets.set(element.name.text, element.propertyName.text);
        if (targets.get(element.propertyName.text) === element.propertyName.text)
          targets.delete(element.propertyName.text);
      }
  }
  const uses: (CodeValueUse & {readonly local: string})[] = [];
  const shadows: Shadow[] = [];
  return {
    visit: (node: ts.Identifier): void => {
      const name = targets.get(node.text);
      if (name === undefined) return;
      const scope = typeScriptShadowScope(ast, node);
      if (scope !== undefined) shadows.push({end: scope.end, name: node.text, start: scope.getStart(file, false)});
      if (typeScriptNameOnly(ast, node)) return;
      const parent = node.parent;
      const call = ast.isCallExpression(parent) || ast.isNewExpression(parent);
      if (call && parent.expression === node) return;
      uses.push({
        end: node.end,
        local: node.text,
        name,
        start: node.getStart(file, false),
        ...(call ? {callStart: parent.getStart(file, false)} : {}),
      });
    },
    result: (): readonly CodeValueUse[] => unshadowed(uses, shadows),
  };
}

const USE_LINE_LIMIT = 3;

/** Offsets of the shown text: the use line, from the start of its call when that is at most three lines. */
export function valueUseRange(
  use: CodeValueUse,
  lineOf: (offset: number) => number,
): {readonly firstLine: number; readonly line: number} {
  const line = lineOf(use.start);
  const callLine = use.callStart === undefined ? line : lineOf(use.callStart);
  return {firstLine: line - callLine < USE_LINE_LIMIT ? callLine : line, line};
}

/** The last name segment, so that a qualified member such as `Store.restore` matches its call text `restore`. */
export const simpleName = (name: string) => EffectArray.lastNonEmpty(EffectString.split(/[.:#]/u)(name)) ?? name;

/** A declaration that other code names without an owner. A Go name starts with its package, which is not an owner. */
export function isTopLevelDeclaration(symbol: Pick<CodeGraphSymbol, 'language' | 'qualifiedName'>): boolean {
  const separators = EffectString.split(/[.:#]+/u)(symbol.qualifiedName).length - 1;
  return separators === (symbol.language === 'go' ? 1 : 0);
}
