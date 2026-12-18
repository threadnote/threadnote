import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import {escapeRegExp} from '@threadnote/platform/glob';
import type * as ts from 'typescript/ast';
import type {Node as TreeSitterNode} from 'web-tree-sitter';
import type {CodeGraphSymbol} from '../types.js';

/** One place where a file uses a target name as a value: an argument, a receiver, a stored or returned reference. */
export interface CodeValueUse {
  /** The target name; an import alias is mapped back to it. */
  readonly name: string;
  /** The name is bound to the target here, not only spelled like it. */
  readonly bound: boolean;
  readonly start: number;
  readonly end: number;
  /** Start of the call that takes the name as a direct argument. */
  readonly callStart?: number;
}

/** The names to look for in one file. */
export interface CodeValueNames {
  /** Target names; a match that is not bound to a target only shows that a dynamic call may exist. */
  readonly spelled: ReadonlySet<string>;
  /** Names that mean the target without an import: its declaring file, or another file of its Go package. */
  readonly declared: ReadonlySet<string>;
  /** Resolved imports of the targets: the span of the import in the graph and the name of the target. */
  readonly imports: readonly CodeValueImport[];
  /** Imports of the targets in a TypeScript file that changed after indexing, where no graph span is valid. */
  readonly importedAs?: readonly CodeValueImportSource[];
}

interface CodeValueImport {
  readonly start: number;
  readonly end: number;
  /** The name of the target. */
  readonly name: string;
}

/** A target as an import statement spells it. */
export interface CodeValueImportSource {
  readonly imported: string;
  readonly module: string;
  readonly name: string;
}

interface CodeValueUses {
  /** False when a bound stopped the scan, so uses can be missing. */
  readonly complete: boolean;
  readonly uses: readonly CodeValueUse[];
}

/** A local name that is checked in a file, with the target name that it stands for. */
interface LocalName {
  readonly bound: boolean;
  readonly name: string;
}

type TreeSitterLanguage = 'go' | 'python' | 'rust';

/** Spelled target names checked in one Go, Python or Rust file; more matches leave the file unscanned. */
const VALUE_MATCH_LIMIT = 256;
/** Uses and shadowing declarations kept from one TypeScript file. */
const TYPESCRIPT_USE_LIMIT = 1_000;
const TYPESCRIPT_SHADOW_LIMIT = 1_000;

function localNames(names: CodeValueNames, imported: ReadonlyMap<string, string>): ReadonlyMap<string, LocalName> {
  const locals = new Map<string, LocalName>();
  for (const name of names.spelled) locals.set(name, {bound: false, name});
  for (const name of names.declared) locals.set(name, {bound: true, name});
  for (const [local, name] of imported) locals.set(local, {bound: true, name});
  return locals;
}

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
    as_pattern_target: ['*'],
    assignment: ['left'],
    default_parameter: ['name'],
    dictionary_splat_pattern: ['*'],
    for_in_clause: ['left'],
    for_statement: ['left'],
    lambda_parameters: ['*'],
    list_splat_pattern: ['*'],
    named_expression: ['name'],
    parameters: ['*'],
    typed_default_parameter: ['name'],
    typed_parameter: ['*'],
  },
  rust: {
    closure_parameters: ['*'],
    for_expression: ['pattern'],
    let_condition: ['pattern'],
    let_declaration: ['pattern'],
    match_arm: ['pattern'],
    parameter: ['pattern'],
  },
};
/** Nodes that only group the names of one binding. */
const TREE_SITTER_NAME_LISTS = new Set([
  'captured_pattern',
  'expression_list',
  'field_pattern',
  'list_pattern',
  'match_pattern',
  'mut_pattern',
  'or_pattern',
  'pattern_list',
  'ref_pattern',
  'reference_pattern',
  'slice_pattern',
  'struct_pattern',
  'tuple_pattern',
  'tuple_struct_pattern',
]);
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
  rust: new Set([
    'block',
    'closure_expression',
    'for_expression',
    'function_item',
    'if_expression',
    'match_arm',
    'while_expression',
  ]),
};

const climb = (node: TreeSitterNode | null, accept: (node: TreeSitterNode) => boolean): TreeSitterNode | undefined => {
  let current = node;
  while (current !== null && !accept(current)) current = current.parent;
  return current ?? undefined;
};

/** The scope that a name bound by this node shadows, `null` for a file-level binding, or undefined for no binding. */
function treeSitterBindingScope(language: TreeSitterLanguage, node: TreeSitterNode): TreeSitterNode | null | undefined {
  let bound = node;
  while (
    bound.parent !== null &&
    TREE_SITTER_NAME_LISTS.has(bound.parent.type) &&
    // The constructor of `Some(x)` and the guard of `x if ready` are no bindings.
    bound.parent.childForFieldName('type')?.equals(bound) !== true &&
    bound.parent.childForFieldName('condition')?.equals(bound) !== true
  )
    bound = bound.parent;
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

/** The field name of `Options{Parse: parse}`. A map or array key is a value, so only those types keep it. */
function isGoStructKey(node: TreeSitterNode): boolean {
  const element = node.parent?.type === 'literal_element' ? node.parent : node;
  const pair = element.parent;
  if (pair?.type !== 'keyed_element' || pair.namedChildren[0]?.equals(element) !== true) return false;
  const literal = climb(pair, ancestor => ancestor.type === 'composite_literal');
  return !/^(?:map|array|slice|implicit_length_array)_type$/u.test(literal?.childForFieldName('type')?.type ?? '');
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
      ancestor.type === 'token_tree' ||
      // A Python annotation.
      ancestor.type === 'type'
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
  if (parent.type === 'tuple_struct_pattern') return false;
  if (language === 'go' && isGoStructKey(node)) return false;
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

type LocalUse = CodeValueUse & {readonly local: string};

const unshadowed = (uses: readonly LocalUse[], shadows: readonly Shadow[]) =>
  EffectArray.flatMap(uses, ({local, ...use}): readonly CodeValueUse[] =>
    EffectArray.some(shadows, shadow => shadow.name === local && shadow.start <= use.start && use.end <= shadow.end)
      ? []
      : [use],
  );

/** Local names of the resolved Python and Rust imports: the alias, or the target name itself. */
function treeSitterImportedNames(
  root: TreeSitterNode,
  imports: CodeValueNames['imports'],
): ReadonlyMap<string, string> {
  const imported = new Map<string, string>();
  for (const {start, end, name} of imports) {
    const statement = root.descendantForIndex(start, Math.max(start, end - 1));
    if (statement === null) continue;
    for (const alias of statement.descendantsOfType(['aliased_import', 'use_as_clause'])) {
      const source = alias?.childForFieldName('name') ?? alias?.childForFieldName('path');
      const local = alias?.childForFieldName('alias');
      if (source !== null && source !== undefined && local !== null && local !== undefined)
        if (simpleName(source.text) === name) imported.set(local.text, name);
    }
    for (const identifier of statement.descendantsOfType('identifier')) {
      if (identifier === null || identifier.text !== name) continue;
      const aliased = climb(identifier, node => node.type === 'aliased_import' || node.type === 'use_as_clause');
      const module = statement.childForFieldName('module_name');
      const inModule =
        module !== null && module.startIndex <= identifier.startIndex && identifier.endIndex <= module.endIndex;
      if (aliased === undefined && !inModule) imported.set(name, name);
    }
  }
  return imported;
}

/** Value uses in a parsed Go, Python or Rust file. */
export function treeSitterValueUses(
  language: TreeSitterLanguage,
  root: TreeSitterNode,
  content: string,
  names: CodeValueNames,
): CodeValueUses {
  // A Go import names a package, never a declaration of it.
  const locals = localNames(names, language === 'go' ? new Map() : treeSitterImportedNames(root, names.imports));
  const matches = nameOffsets(content, new Set(locals.keys()), VALUE_MATCH_LIMIT);
  const uses: LocalUse[] = [];
  const shadows: Shadow[] = [];
  for (const {name: local, offset} of EffectArray.take(matches, VALUE_MATCH_LIMIT)) {
    const node = root.descendantForIndex(offset, offset + local.length - 1);
    const target = locals.get(local);
    if (target === undefined || node === null) continue;
    if (node.type !== 'identifier' || node.startIndex !== offset || node.text !== local) continue;
    const scope = treeSitterBindingScope(language, node);
    if (scope === undefined) {
      if (!treeSitterValueReference(language, node)) continue;
      const list = node.parent;
      const call = list !== null && /^arguments?(?:_list)?$/u.test(list.type) ? list.parent : null;
      uses.push({
        ...target,
        end: node.endIndex,
        local,
        start: node.startIndex,
        ...(call === null ? {} : {callStart: call.startIndex}),
      });
    } else if (scope !== null) shadows.push({end: scope.endIndex, name: local, start: scope.startIndex});
  }
  return {complete: matches.length <= VALUE_MATCH_LIMIT, uses: unshadowed(uses, shadows)};
}

/** A node that holds its own names. A `var` is hoisted out of blocks to the function, module or file. */
const isTypeScriptScope = (ast: typeof ts, node: ts.Node, hoisted: boolean) =>
  ast.isSourceFile(node) ||
  ast.isModuleBlock(node) ||
  // Function-like nodes are the nodes with a parameter list.
  'parameters' in node ||
  (!hoisted &&
    (ast.isBlock(node) ||
      ast.isCaseBlock(node) ||
      ast.isCatchClause(node) ||
      ast.isForStatement(node) ||
      ast.isForInStatement(node) ||
      ast.isForOfStatement(node)));

/** `Base` in `class A extends Base` runs at load time; `implements` and an interface `extends` name only types. */
const isExtendedClass = (ast: typeof ts, node: ts.ExpressionWithTypeArguments) =>
  ast.isHeritageClause(node.parent) &&
  node.parent.token === ast.SyntaxKind.ExtendsKeyword &&
  (ast.isClassDeclaration(node.parent.parent) || ast.isClassExpression(node.parent.parent));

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
    (ast.isExpressionWithTypeArguments(parent) && !isExtendedClass(ast, parent)) ||
    ast.isTypeQueryNode(parent) ||
    ast.isTypePredicateNode(parent) ||
    ast.isQualifiedName(parent) ||
    ast.isExportSpecifier(parent) ||
    ast.isJsxClosingElement(parent)
  );
}

/** The scope in which this declared name shadows the target, or undefined for a use or a file-level declaration. */
function typeScriptShadowScope(ast: typeof ts, node: ts.Identifier): ts.Node | undefined {
  // The own name of a function or class expression is visible only inside it.
  if ((ast.isFunctionExpression(node.parent) || ast.isClassExpression(node.parent)) && node.parent.name === node)
    return node.parent;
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
  const list = declaration.parent;
  const hoisted =
    ast.isVariableDeclaration(declaration) &&
    ast.isVariableDeclarationList(list) &&
    (list.flags & ast.NodeFlags.BlockScoped) === 0;
  let scope: ts.Node | undefined = list;
  while (scope !== undefined && !isTypeScriptScope(ast, scope, hoisted)) scope = scope.parent;
  return scope === undefined || ast.isSourceFile(scope) ? undefined : scope;
}

interface TypeScriptImportSpecifier {
  readonly end: number;
  readonly imported: string;
  readonly local: string;
  readonly module: string;
  readonly start: number;
}

function typeScriptImportSpecifiers(ast: typeof ts, file: ts.SourceFile): readonly TypeScriptImportSpecifier[] {
  const specifiers: TypeScriptImportSpecifier[] = [];
  for (const statement of file.statements) {
    if (!ast.isImportDeclaration(statement) || !ast.isStringLiteral(statement.moduleSpecifier)) continue;
    const module = statement.moduleSpecifier.text;
    const add = (node: ts.Node, imported: string, local: string) =>
      specifiers.push({end: node.end, imported, local, module, start: node.getStart(file, false)});
    const clause = statement.importClause;
    if (clause?.name !== undefined) add(clause.name, 'default', clause.name.text);
    if (clause?.namedBindings !== undefined && ast.isNamedImports(clause.namedBindings))
      for (const element of clause.namedBindings.elements)
        add(element, element.propertyName?.text ?? element.name.text, element.name.text);
  }
  return specifiers;
}

/** The span of an import edge covers one import specifier, which gives the module and the imported name. */
const importSources = (
  specifiers: readonly TypeScriptImportSpecifier[],
  imports: readonly CodeValueImport[],
): readonly CodeValueImportSource[] =>
  EffectArray.flatMap(imports, ({end, name, start}) =>
    EffectArray.map(
      EffectArray.filter(specifiers, specifier => specifier.start === start && specifier.end === end),
      ({imported, module}) => ({imported, module, name}),
    ),
  );

/** How the indexed content of a file spells its imports of the targets, to find them again in its current content. */
export const typeScriptImportSources = (
  ast: typeof ts,
  file: ts.SourceFile,
  imports: readonly CodeValueImport[],
): readonly CodeValueImportSource[] => importSources(typeScriptImportSpecifiers(ast, file), imports);

/** Local names of the imports; every specifier of the file with the same module and imported name is the target. */
function typeScriptImportedNames(
  ast: typeof ts,
  file: ts.SourceFile,
  {importedAs = [], imports}: CodeValueNames,
): ReadonlyMap<string, string> {
  const imported = new Map<string, string>();
  if (imports.length === 0 && importedAs.length === 0) return imported;
  const specifiers = typeScriptImportSpecifiers(ast, file);
  for (const source of [...importSources(specifiers, imports), ...importedAs])
    for (const specifier of specifiers)
      if (specifier.module === source.module && specifier.imported === source.imported)
        imported.set(specifier.local, source.name);
  return imported;
}

/** Collect value uses while a TypeScript or JavaScript file is visited. */
export function typeScriptValueUseCollector(ast: typeof ts, file: ts.SourceFile, names: CodeValueNames) {
  const locals = localNames(names, typeScriptImportedNames(ast, file, names));
  const uses: LocalUse[] = [];
  const shadows: Shadow[] = [];
  let complete = true;
  return {
    visit: (node: ts.Identifier): void => {
      const target = locals.get(node.text);
      if (target === undefined || !complete) return;
      const scope = typeScriptShadowScope(ast, node);
      if (scope !== undefined) shadows.push({end: scope.end, name: node.text, start: scope.getStart(file, false)});
      complete = shadows.length <= TYPESCRIPT_SHADOW_LIMIT && uses.length <= TYPESCRIPT_USE_LIMIT;
      if (typeScriptNameOnly(ast, node)) return;
      const parent = node.parent;
      const call = ast.isCallExpression(parent) || ast.isNewExpression(parent);
      if (call && parent.expression === node) return;
      uses.push({
        ...target,
        end: node.end,
        local: node.text,
        start: node.getStart(file, false),
        ...(call ? {callStart: parent.getStart(file, false)} : {}),
      });
    },
    // Past a bound a missing shadow could make a false use, so the file gives none that is bound to the target.
    result: (): CodeValueUses => ({
      complete,
      uses: complete
        ? unshadowed(uses, shadows)
        : EffectArray.map(uses, ({local: _, ...use}) => ({...use, bound: false})),
    }),
  };
}

/** The last name segment, so that a qualified member such as `Store.restore` matches its call text `restore`. */
export const simpleName = (name: string) => EffectArray.lastNonEmpty(EffectString.split(/[.:#]/u)(name)) ?? name;

/** A declaration that other code names without an owner. A Go name starts with its package, which is not an owner. */
export function isTopLevelDeclaration(symbol: Pick<CodeGraphSymbol, 'language' | 'qualifiedName'>): boolean {
  const separators = EffectString.split(/[.:#]+/u)(symbol.qualifiedName).length - 1;
  return separators === (symbol.language === 'go' ? 1 : 0);
}
