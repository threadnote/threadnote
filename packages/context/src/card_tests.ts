import {Array as EffectArray, Option} from 'effect';
import * as EffectString from 'effect/String';
import {isCodeGraphFixturePath} from '@threadnote/graph/resolution/fixture';
import {codeGraphSymbolPathClass} from '@threadnote/graph/store/query/core';
import {
  contextBriefCardPlacesText,
  contextBriefCardUses,
  withContextBriefCardPlaces,
  withContextBriefCardUses,
} from './card_uses.js';
import {
  CONTEXT_BRIEF_LEXICAL_CONFIG_FILE,
  CONTEXT_BRIEF_LEXICAL_DATA_FILE,
  contextBriefLexicalTaskWords,
  isContextBriefCompoundName,
  type ContextBriefLexicalMatch,
} from './lexical_evidence.js';
import {withContextBriefCardSources} from './source_projection.js';
import type {
  ContextBriefCardTestsV1,
  ContextBriefGraphCardV1,
  ContextBriefGraphEvidenceV1,
  ContextBriefLogicalResultV1,
  ContextBriefTextTestsV1,
  ContextBriefV1,
} from './types.js';

/** Best cards that show test files of their symbol, and test files in one line. */
const CONTEXT_BRIEF_TEST_CARDS = 3;
const CONTEXT_BRIEF_TEST_FILES = 2;

/** A module is a file and a section is a part of a document, so no test is theirs. */
const testCards = (cards: readonly ContextBriefGraphCardV1[]) =>
  EffectArray.filter(cards, ({symbol: {kind}}) => kind !== 'module' && kind !== 'section').slice(
    0,
    CONTEXT_BRIEF_TEST_CARDS,
  );

/**
 * A local variable only holds a value of that name for its function. A card does not know the kind of its container;
 * by convention a namespace or a class starts with a capital letter, and a function or a method does not.
 */
const isLocalVariable = ({kind, name, qualifiedName}: ContextBriefGraphCardV1['symbol']) =>
  kind === 'variable' &&
  /(?:^|[^\p{L}\p{N}_$])[^\p{Lu}][\p{L}\p{N}_$]*[^\p{L}\p{N}_$]+$/u.test(
    EffectString.slice(0, qualifiedName.length - name.length)(qualifiedName),
  );

/** The name of a card by which a test file with the same stem can name it. */
const ownNames = ({symbol}: ContextBriefGraphCardV1): readonly string[] =>
  isContextBriefCompoundName(symbol.name) && !isLocalVariable(symbol) ? [symbol.name] : [];

/** Names to find in test files and in the files of the best cards. */
export function contextBriefTestScan(
  graph: ContextBriefGraphEvidenceV1,
  task: string,
): {readonly names: readonly string[]; readonly paths: readonly string[]} {
  const cards = testCards(graph.cards);
  return {
    names: EffectArray.dedupe([
      ...contextBriefLexicalTaskWords(task).identifiers,
      ...EffectArray.flatMap(cards, ownNames),
    ]),
    paths: EffectArray.dedupe(EffectArray.map(cards, card => card.symbol.path)),
  };
}

/**
 * Test files of the best cards by a name in their text. Two kinds of names count:
 *
 * - An identifier of the task. It belongs to one card whose own lines hold it: a test of `renderBuiltUrl` concerns the
 *   function that reads it. A local variable comes last, and the symbol of that name comes first.
 * - The own name of a card, only in a test file with the same stem: `build.spec.ts` for `build.ts`.
 */
export function contextBriefTextTests(
  graph: ContextBriefGraphEvidenceV1,
  task: string,
  matches: readonly ContextBriefLexicalMatch[],
): readonly ContextBriefTextTestsV1[] {
  const cards = testCards(graph.cards);
  const owners = new Map(
    EffectArray.map(contextBriefLexicalTaskWords(task).identifiers, name => {
      const holders = EffectArray.filter(cards, ({endLine = 0, symbol}) =>
        EffectArray.some(
          matches,
          ({line, path, text}) => text === name && path === symbol.path && symbol.line <= line && line <= endLine,
        ),
      ).sort(
        ({symbol: left}, {symbol: right}) =>
          Number(isLocalVariable(left)) - Number(isLocalVariable(right)) ||
          Number(right.name === name) - Number(left.name === name),
      );
      return [name, holders[0]?.ref];
    }),
  );
  const inTests = EffectArray.filter(matches, ({path}) => isTestFile(path));
  return EffectArray.map(cards, card => {
    const files = new Map<string, ContextBriefCardTestsV1['files'][number]>();
    for (const {line, path, text: name} of inTests) {
      const own = ownNames(card).includes(name) && hasSameStem(path, card);
      if (path === card.symbol.path || (owners.get(name) !== card.ref && !own)) continue;
      const file = files.get(path) ?? {lines: [], name, path};
      if (file.name === name) files.set(path, {...file, lines: EffectArray.dedupe([...file.lines, line])});
    }
    return {files: [...files.values()], ref: card.ref};
  });
}

const isTestFile = (path: string) =>
  codeGraphSymbolPathClass(path) === 'test' &&
  !isCodeGraphFixturePath(path) &&
  !CONTEXT_BRIEF_LEXICAL_CONFIG_FILE.test(path) &&
  !CONTEXT_BRIEF_LEXICAL_DATA_FILE.test(path);

const fileStem = (path: string) => /([^/.]*)[^/]*$/u.exec(path)?.[1] ?? '';
/** The stem of `load.test.ts`, `load_test.go`, `test_load.py` and `loadTest.java` is `load`, and it can be uncut too. */
const hasSameStem = (test: string, {symbol: {path}}: ContextBriefGraphCardV1) =>
  [fileStem(test), EffectString.replace(/^test_|[_-]?(?:[Tt]est|[Ss]pec)s?$/u, '')(fileStem(test))].includes(
    fileStem(path),
  );

const sharedDirectories = (left: string, right: string) => {
  const directories = EffectString.split('/')(left).slice(0, -1);
  const others = EffectString.split('/')(right).slice(0, -1);
  return EffectArray.findFirstIndex(directories, (directory, index) => directory !== others[index]).pipe(
    Option.getOrElse(() => directories.length),
  );
};

/**
 * Known test files of a card: those that use its symbol in the graph and those that name it in their text. A file with
 * the same stem comes first, then a graph use, then the nearest file.
 */
export function contextBriefCardTests(
  card: ContextBriefGraphCardV1,
  {incomingUses = [], textTests = []}: Pick<ContextBriefGraphEvidenceV1, 'incomingUses' | 'textTests'>,
): ContextBriefCardTestsV1['files'] {
  const used: ContextBriefCardTestsV1['files'] = EffectArray.filter(
    contextBriefCardUses(card, incomingUses, []).files,
    ({path}) => isTestFile(path),
  );
  const named = EffectArray.flatMap(textTests, ({files, ref}) => (ref === card.ref ? files : []));
  const {path} = card.symbol;
  return [
    ...used,
    ...EffectArray.filter(named, file => !EffectArray.some(used, known => known.path === file.path)),
  ].sort(
    (left, right) =>
      Number(hasSameStem(right.path, card)) - Number(hasSameStem(left.path, card)) ||
      Number(left.name !== undefined) - Number(right.name !== undefined) ||
      sharedDirectories(right.path, path) - sharedDirectories(left.path, path),
  );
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
  const tested = withContextBriefCardPlaces(used, logical.mode, testCards(used.graph.cards), {
    fits,
    maximumFiles: CONTEXT_BRIEF_TEST_FILES,
    // A test can reach the symbol without a graph use and without its name.
    places: card => ({complete: false, files: contextBriefCardTests(card, logical.graph)}),
    show: (card, tests) => ({...card, tests}),
  });
  return withContextBriefCardSources(tested, logical.graph, fits);
}

/** `tests at least (not proof of coverage): a.test.ts:5 (graph use); b.test.ts:1,2 (text: name); +3 more`. */
export const contextBriefCardTestsText = (tests: ContextBriefCardTestsV1): string =>
  contextBriefCardPlacesText('tests at least (not proof of coverage)', tests, file =>
    file.name === undefined ? ' (graph use)' : ` (text: ${file.name})`,
  );
