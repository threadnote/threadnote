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
  ContextBriefCardUsesV1,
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

/** The name of a card by which a test beside its file can name it. */
const ownNames = ({symbol}: ContextBriefGraphCardV1): readonly string[] =>
  isContextBriefCompoundName(symbol.name) && !isLocalVariable(symbol) ? [symbol.name] : [];

/** Names to find in test files and in the files of the best cards; none when the graph knows tests of each card. */
export function contextBriefTestScan(
  graph: ContextBriefGraphEvidenceV1,
  task: string,
): {readonly names: readonly string[]; readonly paths: readonly string[]} {
  const cards = testCards(graph.cards);
  if (EffectArray.every(cards, card => graphTests(card, graph).files.length > 0)) return {names: [], paths: []};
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
 * - The own name of a card, only in the test beside its file: `build.spec.ts` for `build.ts`.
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
      const beside = ownNames(card).includes(name) && testedStem(path) === fileStem(card.symbol.path);
      if (path === card.symbol.path || (owners.get(name) !== card.ref && !beside)) continue;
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
/** `load` of `load.test.ts`, `load_test.go`, `test_load.py` and `loadTest.java`. */
const testedStem = (path: string) => EffectString.replace(/^test_|[_-]?(?:[Tt]est|[Ss]pec)s?$/u, '')(fileStem(path));

const sharedDirectories = (left: string, right: string) => {
  const directories = EffectString.split('/')(left).slice(0, -1);
  const others = EffectString.split('/')(right).slice(0, -1);
  return EffectArray.findFirstIndex(directories, (directory, index) => directory !== others[index]).pipe(
    Option.getOrElse(() => directories.length),
  );
};

const graphTests = (card: ContextBriefGraphCardV1, {incomingUses = []}: ContextBriefGraphEvidenceV1) => {
  const {complete, files} = contextBriefCardUses(card, incomingUses, []);
  return {complete, files: EffectArray.filter(files, ({path}) => isTestFile(path))};
};

/** Test files that use the card's symbol in the graph, else those that name it in their text; the nearest file first. */
export function contextBriefCardTests(
  card: ContextBriefGraphCardV1,
  graph: ContextBriefGraphEvidenceV1,
): {readonly complete: boolean; readonly files: ContextBriefCardTestsV1['files']} {
  const used = graphTests(card, graph);
  const {complete, files}: ReturnType<typeof contextBriefCardTests> =
    used.files.length > 0
      ? used
      : {
          complete: false,
          files: EffectArray.flatMap(graph.textTests ?? [], tests => (tests.ref === card.ref ? tests.files : [])),
        };
  const {path} = card.symbol;
  return {
    complete,
    files: [...files].sort(
      (left, right) =>
        Number(testedStem(right.path) === fileStem(path)) - Number(testedStem(left.path) === fileStem(path)) ||
        sharedDirectories(right.path, path) - sharedDirectories(left.path, path),
    ),
  };
}

/** The uses without the files whose places the tests line shows. */
function withoutShownTests(
  uses: ContextBriefCardUsesV1 | undefined,
  tests: ContextBriefCardTestsV1,
): ContextBriefCardUsesV1 | undefined {
  const files = EffectArray.filter(
    uses?.files ?? [],
    ({lines, path}) =>
      !EffectArray.some(
        tests.files,
        shown => shown.path === path && EffectArray.every(lines, line => shown.lines.includes(line)),
      ),
  );
  return uses === undefined || files.length === 0 ? undefined : {...uses, files};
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
    places: card => contextBriefCardTests(card, logical.graph),
    show: ({uses: before, ...card}, tests) => {
      const uses = withoutShownTests(before, tests);
      return {...card, tests, ...(uses === undefined ? {} : {uses})};
    },
  });
  return withContextBriefCardSources(tested, logical.graph, fits);
}

/** `tests at least (not proof of coverage): a.test.ts:5 (graph use); b.test.ts:1,2 (text: name); +3 more`. */
export const contextBriefCardTestsText = (tests: ContextBriefCardTestsV1): string =>
  contextBriefCardPlacesText(
    `tests${tests.atLeast === true ? ' at least' : ''} (not proof of coverage)`,
    tests,
    file => (file.name === undefined ? ' (graph use)' : ` (text: ${file.name})`),
  );
