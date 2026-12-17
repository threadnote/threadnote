import {Array as EffectArray, Option} from 'effect';
import type {CodeGraphQueryResult, CodeGraphRelation} from '@threadnote/graph/types';
import {codeGraphSymbolPathScoreMultiplier} from '@threadnote/graph/store/query/core';
import {contextBriefLexicalTaskWords} from './lexical_evidence.js';
import type {
  ContextBriefCardUsesV1,
  ContextBriefGraphCardV1,
  ContextBriefGraphEvidenceV1,
  ContextBriefIncomingUsesV1,
  ContextBriefLogicalResultV1,
  ContextBriefV1,
} from './types.js';

/** Best cards that show where their symbol is used. */
const CONTEXT_BRIEF_USE_CARDS = 3;
/** Files in one line of uses, and lines of one file in a line of places. */
const CONTEXT_BRIEF_USE_FILES = 3;
const CONTEXT_BRIEF_PLACE_FILE_LINES = 4;

/** Relations from code that uses a symbol. The graph has no edge for other value uses, such as a callback argument. */
const USE_RELATIONS = new Set<CodeGraphRelation>([
  'calls',
  'constructs',
  'extends',
  'implements',
  'overrides',
  'reads_or_writes',
  'references',
  'tests',
]);
/** A file that only imports or re-exports a symbol also depends on it. Its import counts when it has no use above. */
const IMPORT_RELATIONS = new Set<CodeGraphRelation>(['imports', 'reexports']);

const isUse = (relation: CodeGraphRelation) => USE_RELATIONS.has(relation) || IMPORT_RELATIONS.has(relation);

/**
 * Places that use each target of an incoming graph read. They are complete only for a current graph of the whole
 * repository without a warning; a read that stops at a limit always has one.
 */
export function contextBriefIncomingUses(
  result: Pick<CodeGraphQueryResult, 'edges' | 'freshness' | 'projectCoverage' | 'warnings'>,
): readonly ContextBriefIncomingUsesV1[] {
  const complete =
    result.freshness === 'current' &&
    result.projectCoverage?.kind !== 'project' &&
    result.projectCoverage?.completeness !== 'partial' &&
    result.warnings.length === 0;
  const places = new Map<string, ContextBriefIncomingUsesV1['places'][number][]>();
  for (const {evidencePath, evidenceSpan, relation, targetId} of result.edges) {
    if (targetId === undefined) continue;
    const of = places.get(targetId) ?? [];
    places.set(targetId, of);
    if (isUse(relation)) of.push({line: evidenceSpan.line, path: evidencePath, relation});
  }
  return EffectArray.map([...places], ([ref, of]) => ({complete, places: of, ref}));
}

/** Uses among the relationships that a brief holds. The task read selects these, so they are never complete. */
export function contextBriefContractUses(
  contracts: ContextBriefGraphEvidenceV1['contracts'],
): readonly ContextBriefIncomingUsesV1[] {
  return EffectArray.flatMap(contracts, ({evidence: {line, path}, relation, targetRef}) =>
    isUse(relation) ? [{complete: false, places: [{line, path, relation}], ref: targetRef}] : [],
  );
}

/** Uses of a card's symbol in other files, product files first. A module card has none: it stands for a file. */
export function contextBriefCardUses(
  card: ContextBriefGraphCardV1,
  incomingUses: readonly ContextBriefIncomingUsesV1[],
  taskTerms: readonly string[],
): {readonly complete: boolean; readonly files: ContextBriefCardUsesV1['files']} {
  if (card.symbol.kind === 'module') return {complete: false, files: []};
  const reads = EffectArray.filter(incomingUses, uses => uses.ref === card.ref);
  const places = EffectArray.filter(
    EffectArray.flatMap(reads, uses => uses.places),
    place => place.path !== card.symbol.path,
  );
  const files = EffectArray.map(EffectArray.dedupe(EffectArray.map(places, place => place.path)), path => {
    const inFile = EffectArray.filter(places, place => place.path === path);
    const used = EffectArray.filter(inFile, place => USE_RELATIONS.has(place.relation));
    const lines = EffectArray.map(used.length > 0 ? used : inFile, place => place.line);
    return {
      lines: EffectArray.dedupe(lines).sort((left, right) => left - right),
      path,
      product: codeGraphSymbolPathScoreMultiplier(path, taskTerms),
      used: Number(used.length > 0),
    };
  }).sort((left, right) => right.product - left.product || right.used - left.used);
  return {
    complete: EffectArray.some(reads, uses => uses.complete),
    files: EffectArray.map(files, ({lines, path}) => ({lines, path})),
  };
}

const countPlaces = (files: ContextBriefCardUsesV1['files']) =>
  EffectArray.reduce(files, 0, (total, {lines}) => total + lines.length);

/** Add a line of places to each of the given cards, as far as free budget allows. Each place not named is in the count. */
export function withContextBriefCardPlaces<File extends ContextBriefCardUsesV1['files'][number]>(
  brief: ContextBriefV1,
  mode: ContextBriefLogicalResultV1['mode'],
  cards: readonly ContextBriefGraphCardV1[],
  {
    fits,
    maximumFiles,
    places,
    show,
  }: {
    readonly fits: (brief: ContextBriefV1) => boolean;
    readonly maximumFiles: number;
    readonly places: (card: ContextBriefGraphCardV1) => {readonly complete: boolean; readonly files: readonly File[]};
    readonly show: (
      card: ContextBriefGraphCardV1,
      shown: ContextBriefCardUsesV1 & {readonly files: readonly File[]},
    ) => ContextBriefGraphCardV1;
  },
): ContextBriefV1 {
  if (mode !== 'brief' && mode !== 'locate') return brief;
  return EffectArray.reduce(cards, brief, (current, {ref}) => {
    const card = EffectArray.findFirst(current.graph.cards, value => value.ref === ref).pipe(Option.getOrThrow);
    const {complete, files} = places(card);
    for (let limit = Math.min(maximumFiles, files.length); limit > 0; limit -= 1) {
      const shown = EffectArray.map(files.slice(0, limit), file => ({
        ...file,
        lines: file.lines.slice(0, CONTEXT_BRIEF_PLACE_FILE_LINES),
      }));
      const omitted = countPlaces(files) - countPlaces(shown);
      const next = show(card, {
        ...(complete ? {} : {atLeast: true as const}),
        files: shown,
        ...(omitted === 0 ? {} : {omitted}),
      });
      const shownCards = EffectArray.map(current.graph.cards, value => (value === card ? next : value));
      const changed = {...current, graph: {...current.graph, cards: shownCards}};
      if (fits(changed)) return changed;
    }
    return current;
  });
}

export function withContextBriefCardUses(
  brief: ContextBriefV1,
  {graph, mode, task}: ContextBriefLogicalResultV1,
  fits: (brief: ContextBriefV1) => boolean,
): ContextBriefV1 {
  const {terms} = contextBriefLexicalTaskWords(task);
  return withContextBriefCardPlaces(brief, mode, brief.graph.cards.slice(0, CONTEXT_BRIEF_USE_CARDS), {
    fits,
    maximumFiles: CONTEXT_BRIEF_USE_FILES,
    places: card => contextBriefCardUses(card, graph.incomingUses ?? [], terms),
    show: (card, uses) => ({...card, uses}),
  });
}

/** `label: a.ts:1,2; b.ts:3; +4 more`. */
export function contextBriefCardPlacesText<File extends ContextBriefCardUsesV1['files'][number]>(
  label: string,
  {files, omitted}: {readonly files: readonly File[]; readonly omitted?: number},
  suffix: (file: File) => string = () => '',
): string {
  const places = EffectArray.map(
    files,
    file => `${file.path}:${EffectArray.join(EffectArray.map(file.lines, String), ',')}${suffix(file)}`,
  );
  return `${label}: ${EffectArray.join([...places, ...(omitted === undefined ? [] : [`+${omitted} more`])], '; ')}`;
}

/** `at least` when the graph read did not see every use. */
export const contextBriefCardUsesText = (uses: ContextBriefCardUsesV1): string =>
  contextBriefCardPlacesText(`used in${uses.atLeast === true ? ' at least' : ''}`, uses);
