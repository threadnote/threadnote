import {Array as EffectArray} from 'effect';
import * as EffectString from 'effect/String';
import type {CodeGraphQueryResult, CodeGraphRelation} from '@threadnote/graph/types';
import {codeGraphSymbolPathScoreMultiplier} from '@threadnote/graph/store/query/core';
import {withContextBriefCardSources} from './source_projection.js';
import type {
  ContextBriefCardUsesV1,
  ContextBriefGraphEvidenceV1,
  ContextBriefIncomingUsesV1,
  ContextBriefV1,
} from './types.js';

/** Best cards that show where their symbol is used. */
const CONTEXT_BRIEF_USE_CARDS = 3;
/** Files in one line of uses, and lines of one file. */
const CONTEXT_BRIEF_USE_FILES = 3;
const CONTEXT_BRIEF_USE_FILE_LINES = 4;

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
/** A file that only imports or re-exports a symbol still depends on it; next to a real use the line says nothing new. */
const IMPORT_RELATIONS = new Set<CodeGraphRelation>(['imports', 'reexports']);

const isUse = (relation: CodeGraphRelation) => USE_RELATIONS.has(relation) || IMPORT_RELATIONS.has(relation);

/** Places that use each target of an incoming graph read. It is complete only when no limit ended the read. */
export function contextBriefIncomingUses(
  result: Pick<CodeGraphQueryResult, 'edges' | 'warnings'>,
  edgeLimit: number,
): readonly ContextBriefIncomingUsesV1[] {
  const complete =
    result.edges.length < edgeLimit && !EffectArray.some(result.warnings, EffectString.includes('budget'));
  const places = new Map<string, ContextBriefIncomingUsesV1['places'][number][]>();
  for (const {evidencePath, evidenceSpan, relation, targetId} of result.edges) {
    if (targetId === undefined) continue;
    const of = places.get(targetId) ?? [];
    places.set(targetId, of);
    if (isUse(relation)) of.push({line: evidenceSpan.line, path: evidencePath, relation});
  }
  return EffectArray.map([...places], ([ref, of]) => ({complete, places: of, ref}));
}

/**
 * Uses of the best cards in other files, product files first. A card that no follow-up read covers gets the uses among
 * the relationships of the task read, so its count is a lower bound. One more read for such cards was measured: it
 * named no further changed file in 170 briefs of real tasks. A module card has no line: it stands for a file, not for a symbol.
 */
export function contextBriefCardUses(
  graph: Pick<ContextBriefGraphEvidenceV1, 'cards' | 'contracts'>,
  incoming: readonly ContextBriefIncomingUsesV1[],
  taskTerms: readonly string[],
): NonNullable<ContextBriefGraphEvidenceV1['cardUses']> {
  return EffectArray.flatMap(graph.cards.slice(0, CONTEXT_BRIEF_USE_CARDS), card => {
    if (card.symbol.kind === 'module') return [];
    const reads = EffectArray.filter(incoming, uses => uses.ref === card.ref);
    const places = EffectArray.filter(
      [
        ...EffectArray.flatMap(reads, uses => uses.places),
        ...EffectArray.flatMap(graph.contracts, ({evidence, relation, targetRef}) =>
          targetRef === card.ref && isUse(relation) ? [{...evidence, relation}] : [],
        ),
      ],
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
    return files.length === 0
      ? []
      : [
          {
            complete: EffectArray.some(reads, uses => uses.complete),
            files: EffectArray.map(files, ({lines, path}) => ({lines, path})),
            ref: card.ref,
          },
        ];
  });
}

/** The line of a card with at most `fileLimit` files. Each use that it does not name is in the count. */
function cardUses(
  {complete, files}: NonNullable<ContextBriefGraphEvidenceV1['cardUses']>[number],
  fileLimit: number,
): ContextBriefCardUsesV1 {
  const shown = EffectArray.map(files.slice(0, fileLimit), ({lines, path}) => ({
    lines: lines.slice(0, CONTEXT_BRIEF_USE_FILE_LINES),
    path,
  }));
  const count = (of: typeof files) => EffectArray.reduce(of, 0, (total, {lines}) => total + lines.length);
  const omitted = count(files) - count(shown);
  return {
    ...(complete ? {} : {atLeast: true as const}),
    files: shown,
    ...(omitted === 0 ? {} : {omitted}),
  };
}

/** Add to each best card the line of its uses, as far as free budget allows. */
function withContextBriefCardUses(
  brief: ContextBriefV1,
  graph: ContextBriefGraphEvidenceV1,
  fits: (brief: ContextBriefV1) => boolean,
): ContextBriefV1 {
  return EffectArray.reduce(graph.cardUses ?? [], brief, (current, uses) => {
    if (!EffectArray.some(current.graph.cards, card => card.ref === uses.ref)) return current;
    for (let files = Math.min(CONTEXT_BRIEF_USE_FILES, uses.files.length); files > 0; files -= 1) {
      const line = cardUses(uses, files);
      const next = {
        ...current,
        graph: {
          ...current.graph,
          cards: EffectArray.map(current.graph.cards, card => (card.ref === uses.ref ? {...card, uses: line} : card)),
        },
      };
      if (fits(next)) return next;
    }
    return current;
  });
}

/**
 * Fill the free budget of a finished brief: first the short lines of uses, then source excerpts. The order matters only
 * in a small budget, where a line costs a few source lines and names other files.
 */
export function withContextBriefCardEvidence(
  brief: ContextBriefV1,
  graph: ContextBriefGraphEvidenceV1,
  fits: (brief: ContextBriefV1) => boolean,
): ContextBriefV1 {
  return withContextBriefCardSources(withContextBriefCardUses(brief, graph, fits), graph, fits);
}

/** `used in: a.ts:1,2; b.ts:3; +4 more`; `at least` when the graph read did not see every use. */
export function contextBriefCardUsesText({atLeast, files, omitted}: ContextBriefCardUsesV1): string {
  const places = EffectArray.map(
    files,
    ({lines, path}) => `${path}:${EffectArray.join(EffectArray.map(lines, String), ',')}`,
  );
  return `used in${atLeast === true ? ' at least' : ''}: ${EffectArray.join([...places, ...(omitted === undefined ? [] : [`+${omitted} more`])], '; ')}`;
}
