import {Array as EffectArray, Option} from 'effect';
import * as EffectString from 'effect/String';
import {parseCodeGraphSeedPath} from '@threadnote/graph/query/selector';
import {codeGraphSymbolPathClass, codeGraphSymbolPathScoreMultiplier} from '@threadnote/graph/store/query/core';
import {CONTEXT_BRIEF_LEXICAL_CONFIG_FILE} from './lexical_evidence.js';
import {CONTEXT_BRIEF_AGENT_CARDS, CONTEXT_BRIEF_AGENT_TEXT_MATCHES} from './lexical_projection.js';
import {
  CONTEXT_BRIEF_GRAPH_WEAK_MATCH_GAP,
  CONTEXT_BRIEF_WEAK_MATCH_LEADS,
  type ContextBriefGraphCardV1,
  type ContextBriefGraphContractV1,
  type ContextBriefGraphEvidenceV1,
  type ContextBriefLexicalEvidenceV1,
  type ContextBriefLexicalHitV1,
} from './types.js';

/** The best text matches that a follow-up graph read may resolve to indexed files. */
export const CONTEXT_BRIEF_LEXICAL_ANCHOR_PATHS = 3;

/**
 * Rank-fusion constant. A file that both the graph search and the text scan find ranks above a file that only one
 * of them finds near the top; files that only one lane finds interleave by rank.
 */
const FUSION_RANK_OFFSET = 60;

/** Paths of the best text matches that no graph card names yet. A follow-up graph read resolves them to cards. */
export function contextBriefLexicalAnchorPaths(
  graph: ContextBriefGraphEvidenceV1,
  hits: readonly ContextBriefLexicalHitV1[],
): readonly string[] {
  const cardPaths = new Set(EffectArray.map(graph.cards, card => card.symbol.path));
  return EffectArray.filter(
    EffectArray.dedupe(EffectArray.map(hits.slice(0, CONTEXT_BRIEF_LEXICAL_ANCHOR_PATHS), hit => hit.path)),
    path => !cardPaths.has(path),
  );
}

/**
 * Fuse the graph's task search with the text scan. A file that a text match names and the graph resolves gets one
 * card (its module, else its first card in the anchored read). Cards are then ordered by file with reciprocal rank
 * fusion of the graph rank and the text rank. On a tie, a text match of two or more distinct terms ranks first,
 * because it joins task words that a graph search match names one at a time; a text match of one term yields to the
 * graph match, which often names the exact symbol. Examples, tests and documents count less than product source, unless
 * the words of the task (`taskTerms`) ask for that class. The order inside one file is kept. Only card order and the
 * added cards change: contracts, coverage, gaps and the validation fence stay those of the task read.
 */
export function fuseContextBriefLexicalGraphCards(
  graph: ContextBriefGraphEvidenceV1,
  anchored: ContextBriefGraphEvidenceV1 | undefined,
  hits: readonly ContextBriefLexicalHitV1[],
  taskTerms: readonly string[] = [],
): ContextBriefGraphEvidenceV1 {
  if (hits.length === 0) return graph;
  const lexicalRank = new Map<string, number>();
  // The text rank of a file whose text match has several distinct terms: only that rank breaks a fusion tie.
  const multiTermRank = new Map<string, number>();
  for (const hit of hits)
    if (!lexicalRank.has(hit.path)) {
      const rank = lexicalRank.size;
      lexicalRank.set(hit.path, rank);
      if (hit.terms.length >= 2) multiTermRank.set(hit.path, rank);
    }
  const anchorPaths = contextBriefLexicalAnchorPaths(graph, hits);
  const known = new Set(EffectArray.map(graph.cards, card => card.id));
  const added: ContextBriefGraphCardV1[] = [];
  for (const path of anchorPaths) {
    const inFile = EffectArray.filter(anchored?.cards ?? [], card => card.symbol.path === path && !known.has(card.id));
    const card = Option.getOrElse(
      EffectArray.findFirst(inFile, candidate => candidate.symbol.kind === 'module'),
      () => inFile[0],
    );
    if (card === undefined) continue;
    known.add(card.id);
    added.push(card);
  }
  const graphRank = new Map<string, number>();
  for (const card of graph.cards) if (!graphRank.has(card.symbol.path)) graphRank.set(card.symbol.path, graphRank.size);
  const score = (path: string) => {
    const graphPosition = graphRank.get(path);
    const lexicalPosition = lexicalRank.get(path);
    return (
      codeGraphSymbolPathScoreMultiplier(path, taskTerms) *
      ((graphPosition === undefined ? 0 : 1 / (FUSION_RANK_OFFSET + graphPosition)) +
        (lexicalPosition === undefined ? 0 : 1 / (FUSION_RANK_OFFSET + lexicalPosition)))
    );
  };
  const cards = [...graph.cards, ...added];
  // One card per file first, in fused file order, then the other cards in their graph order.
  const firstOfFile = new Set<string>();
  const leads: ContextBriefGraphCardV1[] = [];
  const rest: ContextBriefGraphCardV1[] = [];
  for (const card of cards) {
    if (firstOfFile.has(card.symbol.path)) rest.push(card);
    else {
      firstOfFile.add(card.symbol.path);
      leads.push(card);
    }
  }
  const multiTermOrder = (path: string) => multiTermRank.get(path) ?? Number.MAX_SAFE_INTEGER;
  const graphOrder = (path: string) => graphRank.get(path) ?? Number.MAX_SAFE_INTEGER;
  const ordered = [
    ...[...leads].sort(
      (left, right) =>
        score(right.symbol.path) - score(left.symbol.path) ||
        multiTermOrder(left.symbol.path) - multiTermOrder(right.symbol.path) ||
        graphOrder(left.symbol.path) - graphOrder(right.symbol.path),
    ),
    ...rest,
  ];
  if (added.length === 0 && EffectArray.every(ordered, (card, index) => card.id === graph.cards[index]?.id))
    return graph;
  return {...graph, cards: EffectArray.map(ordered, (card, rank) => ({...card, rank}))};
}

/** Direct callers of a literal's enclosing symbol that the brief adds. */
export const CONTEXT_BRIEF_LITERAL_CALLERS = 3;

/**
 * The best-ranked card (among the first three) that likely encloses a text match: a non-module symbol in the file of
 * the match that starts at or before the matched line, with no other card of that file starting between them. Cards
 * carry no end line, so this is the nearest known symbol, not a proven enclosure. Its callers are likely change sites.
 */
export function contextBriefLiteralOwnerCard(
  graph: ContextBriefGraphEvidenceV1,
  hits: readonly ContextBriefLexicalHitV1[],
): ContextBriefGraphCardV1 | undefined {
  const symbols = EffectArray.filter(graph.cards, card => card.symbol.kind !== 'module');
  const nearest = (card: ContextBriefGraphCardV1, line: number) =>
    card.symbol.line <= line &&
    !EffectArray.some(
      symbols,
      other =>
        other.symbol.path === card.symbol.path && other.symbol.line > card.symbol.line && other.symbol.line <= line,
    );
  return EffectArray.findFirst(
    graph.cards.slice(0, 3),
    card =>
      card.symbol.kind !== 'module' &&
      EffectArray.some(hits, hit => hit.path === card.symbol.path && nearest(card, hit.line)),
  ).pipe(Option.getOrUndefined);
}

/** Text matches of a named identifier whose enclosing callable the brief resolves. */
const CONTEXT_BRIEF_USE_SITES = 2;

/**
 * Places in product source where a text match holds a `named` identifier of the task, as `path#Lline,line` refs. The
 * callable around such a line reads or implements what the task names. A file where a card already is the symbol of
 * that name needs none. The place in the file of the best card comes first, so its source does too.
 */
export function contextBriefUseSiteRefs(
  graph: ContextBriefGraphEvidenceV1,
  hits: readonly ContextBriefLexicalHitV1[],
  named: readonly string[],
): readonly string[] {
  const sites = EffectArray.filter(
    hits,
    hit =>
      hit.useLines !== undefined &&
      hit.anchored === true &&
      codeGraphSymbolPathClass(hit.path) === 'implementation' &&
      !CONTEXT_BRIEF_LEXICAL_CONFIG_FILE.test(hit.path) &&
      !EffectArray.some(
        graph.cards,
        ({symbol}) => symbol.path === hit.path && named.includes(EffectString.toLowerCase(symbol.name)),
      ),
  ).slice(0, CONTEXT_BRIEF_USE_SITES);
  const cardRank = (path: string) =>
    EffectArray.findFirstIndex(graph.cards, card => card.symbol.path === path).pipe(
      Option.getOrElse(() => graph.cards.length),
    );
  return EffectArray.map(
    sites.sort((left, right) => cardRank(left.path) - cardRank(right.path)),
    hit => `${hit.path}#L${EffectArray.join(EffectArray.map(hit.useLines ?? [], String), ',')}`,
  );
}

/** Leading cards that keep their place before the callers of a use site. */
const CONTEXT_BRIEF_USE_SITE_LEADS = 3;

/**
 * Let the callable around each use site stand for its file in place of the file's first card, which often is only a
 * type that shares words with the name. Files that call it and have no card yet follow the leading cards, so they
 * never displace a lead; product source comes before examples and tests. A callable without a resolved caller adds
 * nothing.
 */
export function withContextBriefUseSites(
  graph: ContextBriefGraphEvidenceV1,
  refs: readonly string[],
  impact: ContextBriefGraphEvidenceV1,
  taskTerms: readonly string[] = [],
): ContextBriefGraphEvidenceV1 {
  const sitePaths = new Set(EffectArray.map(refs, ref => parseCodeGraphSeedPath(ref).path));
  const calls = EffectArray.filter(
    impact.contracts,
    contract => contract.relation === 'calls' && contract.sourceRef !== contract.targetRef,
  );
  const owners = new Map<string, ContextBriefGraphCardV1>();
  for (const card of impact.cards)
    if (
      sitePaths.has(card.symbol.path) &&
      !owners.has(card.symbol.path) &&
      EffectArray.some(calls, contract => contract.targetRef === card.ref)
    )
      owners.set(card.symbol.path, card);
  if (owners.size === 0) return graph;
  const ownerRefs = new Set(EffectArray.map([...owners.values()], owner => owner.ref));
  const replaced: ContextBriefGraphCardV1[] = [];
  const files = new Set<string>();
  const leads = EffectArray.flatMap([...graph.cards, ...owners.values()], card => {
    const owner = files.has(card.symbol.path) ? undefined : owners.get(card.symbol.path);
    files.add(card.symbol.path);
    if (owner === undefined) return ownerRefs.has(card.ref) ? [] : [card];
    if (owner.ref !== card.ref) replaced.push(card);
    return [owner];
  });
  const callers: ContextBriefGraphCardV1[] = [];
  const ownerCalls = EffectArray.filter(calls, contract => ownerRefs.has(contract.targetRef)).sort(
    (left, right) =>
      codeGraphSymbolPathScoreMultiplier(right.evidence.path, taskTerms) -
      codeGraphSymbolPathScoreMultiplier(left.evidence.path, taskTerms),
  );
  for (const contract of ownerCalls) {
    const caller = Option.getOrUndefined(EffectArray.findFirst(impact.cards, card => card.ref === contract.sourceRef));
    if (caller === undefined || files.has(caller.symbol.path) || callers.length === CONTEXT_BRIEF_LITERAL_CALLERS)
      continue;
    files.add(caller.symbol.path);
    callers.push(caller);
  }
  const cards = [
    ...leads.slice(0, CONTEXT_BRIEF_USE_SITE_LEADS),
    ...callers,
    ...leads.slice(CONTEXT_BRIEF_USE_SITE_LEADS),
    ...replaced,
  ];
  const refsOfCards = new Set(EffectArray.map(cards, card => card.ref));
  return withLeadingCalls(
    graph,
    cards,
    EffectArray.filter(ownerCalls, contract => refsOfCards.has(contract.sourceRef)).slice(
      0,
      CONTEXT_BRIEF_LITERAL_CALLERS,
    ),
  );
}

/** The graph with these cards, and with these call contracts before its other contracts. */
function withLeadingCalls(
  graph: ContextBriefGraphEvidenceV1,
  cards: readonly ContextBriefGraphCardV1[],
  calls: readonly ContextBriefGraphContractV1[],
): ContextBriefGraphEvidenceV1 {
  const callIds = new Set(EffectArray.map(calls, contract => contract.id));
  const contracts = [...calls, ...EffectArray.filter(graph.contracts, contract => !callIds.has(contract.id))];
  return {
    ...graph,
    cards: EffectArray.map(cards, (card, rank) => ({...card, rank})),
    contracts: EffectArray.map(contracts, (contract, rank) => ({...contract, rank})),
  };
}

/**
 * Add the direct callers of the literal owner card from an incoming impact read. Each caller card follows the owner
 * card (a caller that the task read already found moves to that place), and each call contract into the owner leads the
 * contracts. Only calls edges count: imports and containment do not name a change site. A read of another graph
 * generation adds nothing.
 */
export function withContextBriefLiteralCallers(
  graph: ContextBriefGraphEvidenceV1,
  owner: ContextBriefGraphCardV1,
  impact: ContextBriefGraphEvidenceV1 | undefined,
): ContextBriefGraphEvidenceV1 {
  if (impact === undefined) return graph;
  const calls = EffectArray.filter(
    impact.contracts,
    contract => contract.relation === 'calls' && contract.targetRef === owner.ref && contract.sourceRef !== owner.ref,
  ).slice(0, CONTEXT_BRIEF_LITERAL_CALLERS);
  if (calls.length === 0) return graph;
  // A caller that the task read already found keeps its card but moves up behind the owner.
  const callers = EffectArray.flatMap(calls, contract =>
    EffectArray.findFirst(graph.cards, card => card.ref === contract.sourceRef).pipe(
      Option.orElse(() => EffectArray.findFirst(impact.cards, card => card.ref === contract.sourceRef)),
      Option.match({
        onNone: () => [],
        onSome: card => [card],
      }),
    ),
  );
  const callerRefs = new Set(EffectArray.map(callers, card => card.ref));
  const others = EffectArray.filter(graph.cards, card => !callerRefs.has(card.ref));
  const ownerIndex = EffectArray.findFirstIndex(others, card => card.id === owner.id).pipe(Option.getOrElse(() => 0));
  const cards = [...others.slice(0, ownerIndex + 1), ...callers, ...others.slice(ownerIndex + 1)];
  return withLeadingCalls(graph, cards, calls);
}

/**
 * Give the few shown places of a task brief to evidence that says more. No text match and no card leaves the result, so
 * a match that is the only evidence for a file stays first.
 *
 * - A text match in an example project that the task does not ask for follows the others, and so does a match on a line
 *   that the read source of a best card holds already.
 * - The card of a module names only a file. When a shown text match names a line of that file, the next card of a
 *   product symbol takes the place of the module card, if there is one.
 */
export function withContextBriefInformativeOrder(
  graph: ContextBriefGraphEvidenceV1,
  taskTerms: readonly string[],
): ContextBriefGraphEvidenceV1 {
  if (graph.lexicalHits === undefined) return graph;
  const best = EffectArray.map(graph.cards.slice(0, CONTEXT_BRIEF_AGENT_CARDS), card => card.ref);
  const sources = EffectArray.filter([...(graph.sourceExcerpts ?? []), ...(graph.followUpExcerpts ?? [])], source =>
    EffectArray.some(source.coveredGraphRefs, ref => best.includes(ref)),
  );
  const weakness = ({line, path}: ContextBriefLexicalHitV1) =>
    codeGraphSymbolPathClass(path) === 'example' && codeGraphSymbolPathScoreMultiplier(path, taskTerms) < 1
      ? 2
      : Number(
          EffectArray.some(
            sources,
            source => source.path === path && source.startLine <= line && line <= source.endLine,
          ),
        );
  const lexicalHits = EffectArray.map(
    [...graph.lexicalHits].sort((left, right) => weakness(left) - weakness(right) || left.rank - right.rank),
    (hit, rank) => ({...hit, rank}),
  );
  const shown = new Set(EffectArray.map(lexicalHits.slice(0, CONTEXT_BRIEF_AGENT_TEXT_MATCHES), hit => hit.path));
  const named = ({symbol}: ContextBriefGraphCardV1) => symbol.kind === 'module' && shown.has(symbol.path);
  const leads = graph.cards.slice(0, CONTEXT_BRIEF_AGENT_CARDS);
  const better = EffectArray.filter(
    graph.cards.slice(CONTEXT_BRIEF_AGENT_CARDS),
    ({symbol}) => symbol.kind !== 'module' && codeGraphSymbolPathScoreMultiplier(symbol.path, taskTerms) === 1,
  ).slice(0, EffectArray.filter(leads, named).length);
  const replaced = new Set(EffectArray.filter(leads, named).slice(0, better.length));
  const cards = [
    ...EffectArray.filter(leads, card => !replaced.has(card)),
    ...better,
    ...replaced,
    ...EffectArray.filter(graph.cards.slice(CONTEXT_BRIEF_AGENT_CARDS), card => !better.includes(card)),
  ];
  return {...graph, cards: EffectArray.map(cards, (card, rank) => ({...card, rank})), lexicalHits};
}

/**
 * A weak task search stays weak only when a complete text scan found no anchored match: an anchored text match is a
 * lead of its own, and a scan that did not run or did not finish proves nothing. Only a brief or locate passes the scan here; other
 * modes keep their contracts. A weak brief keeps the first path leads and no contracts, so it stays short.
 */
export function withContextBriefWeakMatch(
  graph: ContextBriefGraphEvidenceV1,
  lexical: ContextBriefLexicalEvidenceV1 | undefined,
): ContextBriefGraphEvidenceV1 {
  if (!graph.gaps.includes(CONTEXT_BRIEF_GRAPH_WEAK_MATCH_GAP)) return graph;
  if (lexical === undefined || lexical.gaps.length > 0 || EffectArray.some(lexical.hits, hit => hit.anchored === true))
    return {...graph, gaps: EffectArray.filter(graph.gaps, gap => gap !== CONTEXT_BRIEF_GRAPH_WEAK_MATCH_GAP)};
  return {...graph, cards: graph.cards.slice(0, CONTEXT_BRIEF_WEAK_MATCH_LEADS), contracts: []};
}
