import {Array as EffectArray, Option} from 'effect';
import * as EffectString from 'effect/String';
import {isCodeGraphFixturePath} from '@threadnote/graph/resolution/fixture';
import {codeGraphSymbolPathClass} from '@threadnote/graph/store/query/core';
import {contextBriefCardUses, withContextBriefCardUses} from './card_uses.js';
import {
  CONTEXT_BRIEF_LEXICAL_CONFIG_FILE,
  CONTEXT_BRIEF_LEXICAL_DATA_FILE,
  contextBriefLexicalTaskWords,
  isContextBriefCompoundName,
  type ContextBriefLexicalMatch,
} from './lexical_evidence.js';
import {showsLocation, withContextBriefCardSources} from './source_projection.js';
import type {
  ContextBriefCardTestsV1,
  ContextBriefGraphCardV1,
  ContextBriefGraphEvidenceV1,
  ContextBriefLogicalResultV1,
  ContextBriefTestNamesV1,
  ContextBriefV1,
} from './types.js';

/** Best cards that show test files of their symbol. */
const CONTEXT_BRIEF_TEST_CARDS = 3;
/** Test files in one line, and lines of one file. */
const CONTEXT_BRIEF_TEST_FILES = 2;
const CONTEXT_BRIEF_TEST_FILE_LINES = 3;

/** A name that a test file must hold to count for a card. A member counts only beside the name of its container. */
interface CardTestName {
  readonly container?: string;
  readonly name: string;
  readonly ref: string;
}

const wholeWord = (name: string) =>
  new RegExp(`(?<![\\p{L}\\p{N}_$])${EffectString.replace(/[$]/gu, '\\$&')(name)}(?![\\p{L}\\p{N}_$])`, 'u');

/**
 * The exact names to find in test files for the best cards. A card has the name of its symbol, and each identifier of
 * the task that the read source of the symbol holds: a test of `renderBuiltUrl` concerns the function that reads it.
 * The card that defines the name takes the identifier, else the first card that holds it, so no two cards repeat files.
 *
 * Only a name of two or more words counts. In vite and vscode a test file that holds such an exported name also imports
 * its module in about 8 of 10 cases; for a one-word name (`send`, `get`) it is 2 of 10, so a list would be chance.
 */
export function contextBriefCardTestNames(graph: ContextBriefGraphEvidenceV1, task: string): readonly CardTestName[] {
  const {identifiers} = contextBriefLexicalTaskWords(task);
  const excerpts = [...(graph.sourceExcerpts ?? []), ...(graph.followUpExcerpts ?? [])];
  const cards = EffectArray.filter(
    EffectArray.filter(graph.cards, card => card.symbol.kind !== 'module').slice(0, CONTEXT_BRIEF_TEST_CARDS),
    ({symbol: {kind, path}}) =>
      codeGraphSymbolPathClass(path) !== 'test' && kind !== 'section' && !CONTEXT_BRIEF_LEXICAL_CONFIG_FILE.test(path),
  );
  const own = new Set(EffectArray.flatMap(cards, ({symbol}) => (isLocalVariable(symbol) ? [] : [symbol.name])));
  const taken = new Set<string>();
  return EffectArray.flatMap(cards, ({ref, repositoryKey, symbol}) => {
    const source = EffectArray.join(
      EffectArray.flatMap(excerpts, excerpt =>
        excerpt.coveredGraphRefs.includes(ref) && showsLocation(excerpt, {...symbol, repositoryKey})
          ? EffectString.split('\n')(excerpt.content).slice(symbol.line - excerpt.startLine)
          : [],
      ),
      '\n',
    );
    const used = EffectArray.filter(
      identifiers,
      name => !taken.has(name) && (own.has(name) ? name === symbol.name : wholeWord(name).test(source)),
    );
    for (const name of used) taken.add(name);
    const container = containerName(symbol);
    return [
      ...EffectArray.map(used, name => ({name, ref})),
      ...(isContextBriefCompoundName(symbol.name) && !taken.has(symbol.name) && !isLocalVariable(symbol)
        ? [{name: symbol.name, ref, ...(container === undefined ? {} : {container})}]
        : []),
    ];
  });
}

/** A local variable does not define its name for other files: a test cannot use it, and another card can define it. */
const isLocalVariable = (symbol: ContextBriefGraphCardV1['symbol']) =>
  symbol.kind === 'variable' && containerName(symbol) !== undefined;

/** `Class` of `Class.method`. */
function containerName({name, qualifiedName}: ContextBriefGraphCardV1['symbol']): string | undefined {
  if (!EffectString.endsWith(name)(qualifiedName)) return undefined;
  return /([\p{L}\p{N}_$]+)[^\p{L}\p{N}_$]+$/u.exec(EffectString.slice(0, -name.length)(qualifiedName))?.[1];
}

/** The places in real test files, by card and name. Fixtures, snapshots and data files are no tests. */
export function contextBriefTestNames(
  names: readonly CardTestName[],
  matches: readonly ContextBriefLexicalMatch[],
): readonly ContextBriefTestNamesV1[] {
  const inTests = EffectArray.filter(matches, ({path}) => isTestFile(path));
  return EffectArray.flatMap(names, ({container, name, ref}) => {
    const beside =
      container === undefined
        ? undefined
        : new Set(EffectArray.flatMap(inTests, ({path, text}) => (text === container ? [path] : [])));
    const places = EffectArray.flatMap(inTests, ({line, path, text}) =>
      text === name && beside?.has(path) !== false ? [{line, path}] : [],
    );
    return places.length === 0 ? [] : [{name, places, ref}];
  });
}

/** `document.test.perf-data.ts`: recorded input of a test, where a name says nothing about the test. */
const TEST_DATA_FILE = /[-_./]data\.[^./]+$/iu;

const isTestFile = (path: string) =>
  codeGraphSymbolPathClass(path) === 'test' &&
  !isCodeGraphFixturePath(path) &&
  !CONTEXT_BRIEF_LEXICAL_CONFIG_FILE.test(path) &&
  !CONTEXT_BRIEF_LEXICAL_DATA_FILE.test(path) &&
  !TEST_DATA_FILE.test(path);

const fileStem = (path: string) => /([^/.]*)[^/]*$/u.exec(path)?.[1] ?? '';

const sharedDirectories = (left: string, right: string) => {
  const directories = EffectString.split('/')(left).slice(0, -1);
  const others = EffectString.split('/')(right).slice(0, -1);
  return EffectArray.findFirstIndex(directories, (directory, index) => directory !== others[index]).pipe(
    Option.getOrElse(() => directories.length),
  );
};

/**
 * Test files of a card, nearest first: a graph use before a name in the text, then the file with the same stem as the
 * card's file, then the file that shares the most directories with it.
 */
export function contextBriefCardTests(
  card: ContextBriefGraphCardV1,
  graph: Pick<ContextBriefGraphEvidenceV1, 'incomingUses' | 'testNames'>,
): ContextBriefCardTestsV1['files'] {
  if (codeGraphSymbolPathClass(card.symbol.path) === 'test') return [];
  const used = EffectArray.filter(contextBriefCardUses(card, graph.incomingUses ?? [], []).files, ({path}) =>
    isTestFile(path),
  );
  const files = new Map<string, ContextBriefCardTestsV1['files'][number]>(
    EffectArray.map(used, file => [file.path, file]),
  );
  for (const {name, places, ref} of graph.testNames ?? [])
    if (ref === card.ref)
      for (const {line, path} of places) {
        const file = files.get(path);
        if (file === undefined) files.set(path, {lines: [line], name, path});
        else if (file.name === name) files.set(path, {...file, lines: EffectArray.dedupe([...file.lines, line])});
      }
  const stem = fileStem(card.symbol.path);
  return [...files.values()].sort(
    (left, right) =>
      Number(left.name !== undefined) - Number(right.name !== undefined) ||
      Number(fileStem(right.path) === stem) - Number(fileStem(left.path) === stem) ||
      sharedDirectories(right.path, card.symbol.path) - sharedDirectories(left.path, card.symbol.path),
  );
}

/** Add to each best card the line of its test files, as far as free budget allows. */
function withContextBriefCardTests(
  brief: ContextBriefV1,
  {graph, mode}: ContextBriefLogicalResultV1,
  fits: (brief: ContextBriefV1) => boolean,
): ContextBriefV1 {
  if (mode !== 'brief' && mode !== 'locate') return brief;
  const best = EffectArray.filter(brief.graph.cards, card => card.symbol.kind !== 'module');
  return EffectArray.reduce(best.slice(0, CONTEXT_BRIEF_TEST_CARDS), brief, (current, card) => {
    const files = contextBriefCardTests(card, graph);
    for (let limit = Math.min(CONTEXT_BRIEF_TEST_FILES, files.length); limit > 0; limit -= 1) {
      const omitted = files.length - limit;
      const tests = {
        files: EffectArray.map(files.slice(0, limit), file => ({
          ...file,
          lines: file.lines.slice(0, CONTEXT_BRIEF_TEST_FILE_LINES),
        })),
        ...(omitted === 0 ? {} : {omitted}),
      };
      const cards = EffectArray.map(current.graph.cards, value => (value.ref === card.ref ? {...value, tests} : value));
      const next = {...current, graph: {...current.graph, cards}};
      if (fits(next)) return next;
    }
    return current;
  });
}

/**
 * Fill the free budget of a finished brief: first the short lines of uses and of tests, then source excerpts. The order
 * matters only in a small budget, where a line costs a few source lines and names other files.
 */
export function withContextBriefCardEvidence(
  brief: ContextBriefV1,
  logical: ContextBriefLogicalResultV1,
  fits: (brief: ContextBriefV1) => boolean,
): ContextBriefV1 {
  const used = withContextBriefCardUses(brief, logical, fits);
  return withContextBriefCardSources(withContextBriefCardTests(used, logical, fits), logical.graph, fits);
}

/** `tests (not proof of coverage): a.test.ts:5 (graph use); b.test.ts:1,2 (text: name); +3 more files`. */
export function contextBriefCardTestsText({files, omitted}: ContextBriefCardTestsV1): string {
  const places = EffectArray.map(
    files,
    ({lines, name, path}) =>
      `${path}:${EffectArray.join(EffectArray.map(lines, String), ',')} (${name === undefined ? 'graph use' : `text: ${name}`})`,
  );
  const more = omitted === undefined ? [] : [`+${omitted} more file${omitted === 1 ? '' : 's'}`];
  return `tests (not proof of coverage): ${EffectArray.join([...places, ...more], '; ')}`;
}
