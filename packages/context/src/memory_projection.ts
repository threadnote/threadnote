import {
  compareContextBriefCodeLinks,
  contextBriefCodeLinkState,
  contextBriefFailureWarning,
  selectContextBriefEditMemories,
} from './memory-evidence.js';
import {CONTEXT_BRIEF_LEXICAL_TEST_SCAN_GAP} from './lexical_evidence.js';
import {isContextBriefLexicalGap} from './lexical_projection.js';
import {Array as EffectArray, Option as EffectOption} from 'effect';
import {isMemoryId} from '@threadnote/memory/identity-alias';
import type {
  ContextBriefEvidenceState,
  ContextBriefGraphCardV1,
  ContextBriefGraphContractV1,
  ContextBriefLogicalMemoryEvidenceV1,
  ContextBriefLogicalResultV1,
  ContextBriefMemoryEvidenceV1,
  ContextBriefResponseFormat,
  ContextBriefV1,
} from './types.js';
import {
  CONTEXT_BRIEF_GRAPH_READ_INCOMPLETE_GAPS,
  CONTEXT_BRIEF_GRAPH_READY_SNAPSHOT_MISSING_GAP,
  CONTEXT_BRIEF_GRAPH_STATUS_DEADLINE_GAP,
  CONTEXT_BRIEF_GRAPH_WEAK_MATCH_GAP,
  CONTEXT_BRIEF_OUTSIDE_PROJECT_GRAPH_GAP,
} from './types.js';
import {
  CONTEXT_BRIEF_NO_STORED_NOTES_GAP,
  contextBriefMemoryWasNotRead,
  contextBriefNoMemoryMatched,
  isContextBriefHandoffChoiceGap,
} from './memory-evidence.js';
import {CONTEXT_BRIEF_SOURCE_EXCERPT_BUDGET_GAP} from './source_projection.js';
import {CONTEXT_BRIEF_CODE_EXCERPT_BYTES, utf8Prefix} from './projection_text.js';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

const STABLE_MEMORY_IDENTITY_UNAVAILABLE_GAP = 'stable-memory-identity-unavailable';

export function isContextBriefExactCurrentContinuation(memory: ContextBriefMemoryEvidenceV1): boolean {
  const summary = memory.citationSummary;
  return (
    memory.continuationCard !== undefined &&
    memory.freshness === 'fresh' &&
    memory.freshnessBasis === 'code-citations' &&
    memory.preciseStatus === 'exact' &&
    (memory.citationErrorCount ?? 0) === 0 &&
    summary?.coverage === 'current-complete' &&
    summary.exact > 0 &&
    summary.relocated === 0 &&
    summary.stale === 0 &&
    summary.unknown === 0
  );
}

/**
 * The conflict that names another handoff that fits a resume task about as well as the first one. It has one address.
 * Memories of one topic that disagree have two or more.
 */
export const contextBriefUndecidedHandoff = (brief: Pick<ContextBriefLogicalResultV1, 'stalenessAndConflicts'>) =>
  EffectOption.getOrUndefined(
    EffectArray.findFirst(
      brief.stalenessAndConflicts,
      issue => issue.kind === 'candidate-conflict' && issue.uris.length === 1,
    ),
  );

export function contextBriefResumeFocusUri(
  logical: Pick<ContextBriefLogicalResultV1, 'activeHandoffs' | 'durableDecisions' | 'mode' | 'stalenessAndConflicts'>,
): string | undefined {
  if (
    logical.mode !== 'resume' ||
    logical.activeHandoffs.length !== 1 ||
    logical.stalenessAndConflicts.length !== 0 ||
    // The focus leaves the decisions out. One that is not compared with the code gives no warning, so it must stay.
    EffectArray.some(logical.durableDecisions, memory => memory.freshness !== 'fresh')
  ) {
    return undefined;
  }
  const handoff = logical.activeHandoffs[0];
  return handoff !== undefined && isContextBriefExactCurrentContinuation(handoff) ? handoff.uri : undefined;
}

/**
 * Where a coverage gap stands when the output is bounded. First comes the gap that says that the task does not
 * clearly name the handoff. Then comes a read that stopped early or failed, or a ref outside the scope: the answer depends on it.
 * Then come the gaps that say why evidence is missing or weak: a spent budget, unread or unmatched memory, no ready
 * graph (the other graph gaps follow from it), weak leads. The rest keep their own order, but a missing line of test
 * files never takes the place of another gap.
 */
export function contextBriefCoverageGapRank(gap: string, rank: number, count: number): number {
  if (isContextBriefHandoffChoiceGap(gap)) return rank - 3 * count;
  if (CONTEXT_BRIEF_GRAPH_READ_INCOMPLETE_GAPS.includes(gap) || gap === CONTEXT_BRIEF_OUTSIDE_PROJECT_GRAPH_GAP)
    return rank - 2 * count;
  if (gap === CONTEXT_BRIEF_LEXICAL_TEST_SCAN_GAP) return rank + count;
  const leading =
    EffectString.endsWith('-budget-exhausted')(gap) ||
    contextBriefMemoryWasNotRead([gap]) ||
    gap === CONTEXT_BRIEF_NO_STORED_NOTES_GAP ||
    contextBriefNoMemoryMatched(gap) ||
    gap === CONTEXT_BRIEF_GRAPH_READY_SNAPSHOT_MISSING_GAP ||
    gap === CONTEXT_BRIEF_GRAPH_WEAK_MATCH_GAP;
  return leading ? rank - count : rank;
}

/** The one coverage gap that the minimum projection keeps. */
export function firstContextBriefCoverageGap(gaps: readonly string[]): readonly string[] {
  const ranked = EffectArray.map(gaps, (gap, rank) => ({
    gap,
    rank: contextBriefCoverageGapRank(gap, rank, gaps.length),
  }));
  return EffectArray.map(ranked.sort((left, right) => left.rank - right.rank).slice(0, 1), ({gap}) => gap);
}

/** A missed status deadline is not graph-only: it also says why the scope is not verified. */
export function isContextBriefGraphOnlyGap(gap: string): boolean {
  if (gap === CONTEXT_BRIEF_GRAPH_STATUS_DEADLINE_GAP) return false;
  return gap === 'no-graph-evidence' || Effect.pipe(gap, EffectString.startsWith('graph-'));
}

export function deriveContextBriefEvidenceState(input: {
  readonly activeHandoffs: readonly ContextBriefMemoryEvidenceV1[];
  readonly cards: readonly ContextBriefGraphCardV1[];
  readonly contracts: readonly ContextBriefGraphContractV1[];
  readonly durableDecisions: readonly ContextBriefMemoryEvidenceV1[];
  readonly gaps: readonly string[];
  readonly logical: ContextBriefLogicalResultV1;
  readonly resumeFocusUri?: string;
  readonly sources: ContextBriefV1['graph']['sources'];
}): ContextBriefEvidenceState {
  const retainedMemories = [...input.activeHandoffs, ...input.durableDecisions];
  // Also a note that the output leaves out counts: it can give no warning and no gap.
  const uncertainMemory =
    contextBriefUndecidedHandoff(input.logical) !== undefined ||
    EffectArray.some(
      [...input.logical.activeHandoffs, ...input.logical.durableDecisions],
      memory => memory.freshness === 'unknown',
    );
  if (input.logical.graph.codeGraphOff === true) {
    if (retainedMemories.length === 0) {
      if (contextBriefMemoryWasNotRead(input.logical.coverage.gaps)) return 'degraded';
      return (input.logical.graph.lexicalHits?.length ?? 0) === 0 ? 'no-match' : 'partial';
    }
    if (EffectArray.some(retainedMemories, memory => memory.freshness === 'stale')) return 'degraded';
    const continued =
      input.logical.mode !== 'resume' ||
      EffectArray.some(retainedMemories, memory => memory.continuationCard !== undefined);
    return continued && !uncertainMemory && EffectArray.every(input.gaps, isContextBriefLexicalGap)
      ? 'sufficient'
      : 'partial';
  }
  const hasEvidence = input.cards.length > 0 || retainedMemories.length > 0;
  if (!hasEvidence)
    return EffectArray.some(input.logical.coverage.gaps, gap => CONTEXT_BRIEF_GRAPH_READ_INCOMPLETE_GAPS.includes(gap))
      ? 'degraded'
      : 'no-match';
  if (
    input.resumeFocusUri !== undefined &&
    input.gaps.length === 0 &&
    input.logical.stalenessAndConflicts.length === 0 &&
    input.logical.scope.freshness === 'fresh' &&
    input.logical.coverage.graph.complete &&
    input.cards.length > 0 &&
    EffectArray.some(input.activeHandoffs, isContextBriefExactCurrentContinuation)
  ) {
    return 'sufficient';
  }
  const unreliable =
    input.logical.scope.freshness !== 'fresh' ||
    !input.logical.coverage.graph.complete ||
    EffectArray.some(retainedMemories, memory => memory.freshness !== 'fresh');
  if (unreliable) return 'degraded';
  const requiresContract = input.logical.mode === 'trace' || input.logical.mode === 'impact';
  const requiresSource = input.sources !== undefined || input.gaps.includes(CONTEXT_BRIEF_SOURCE_EXCERPT_BUDGET_GAP);
  const requiresContinuation = input.logical.mode === 'resume';
  const hasContinuation = EffectArray.some(retainedMemories, memory => memory.continuationCard !== undefined);
  const mandatoryGap = EffectArray.some(
    input.gaps,
    gap => gap !== 'no-relevant-active-memory' && !isContextBriefLexicalGap(gap),
  );
  if (
    input.cards.length === 0 ||
    input.cards.length < input.logical.graph.cards.length ||
    input.logical.graph.continuation !== undefined ||
    (requiresContract && input.contracts.length === 0) ||
    // Compact card spans are presentation only; they never make a brief sufficient.
    (requiresSource && (input.logical.sourceDetail === true ? (input.sources?.length ?? 0) : 0) === 0) ||
    (requiresContinuation && !hasContinuation) ||
    uncertainMemory ||
    mandatoryGap
  ) {
    return 'partial';
  }
  return 'sufficient';
}

export function contextBriefRelationshipMemoryByUri(
  logical: ContextBriefLogicalResultV1,
  uri: string,
): ContextBriefMemoryEvidenceV1 | undefined {
  return EffectOption.getOrUndefined(
    EffectArray.findFirst([...logical.activeHandoffs, ...logical.durableDecisions], memory => memory.uri === uri),
  );
}

export function requiredContextBriefAgentMemoryItems<T extends {readonly id: string; readonly lane: string}>(
  logical: ContextBriefLogicalResultV1,
  items: readonly T[],
  responseFormat: ContextBriefResponseFormat,
  fits: (selected: readonly T[]) => boolean,
): readonly T[] {
  const find = (matches: (item: T) => boolean) => EffectArray.findFirst(items, matches);
  if (logical.mode === 'resume') {
    const first =
      logical.activeHandoffs[0] ??
      EffectOption.getOrUndefined(
        EffectArray.findFirst(logical.durableDecisions, memory => memory.continuationCard !== undefined),
      );
    const other = contextBriefUndecidedHandoff(logical);
    const shown = EffectArray.fromOption(find(item => item.id === first?.uri));
    const named = [...shown, ...EffectArray.fromOption(find(item => item.id === other?.id))];
    // A small budget keeps the handoff and loses the name of the other one. The state stays partial.
    return fits(named) ? named : shown;
  }
  if (responseFormat !== 'agent' || logical.mode !== 'explain' || logical.coverage.memory.codeAnchors !== undefined) {
    return [];
  }
  return EffectArray.getSomes([find(item => item.lane === 'handoff' || item.lane === 'durable-decision')]);
}

/** `linkChange` takes up to 26 bytes in one channel, and an excerpt is in both, so half of it keeps the size. */
const LINK_CHANGE_EXCERPT_BYTES = CONTEXT_BRIEF_CODE_EXCERPT_BYTES - 13;

/**
 * Failed outcomes must not cost the brief a memory or its task summary, compared with the brief that does not know them:
 * two warnings, then one, then none. At the end there is no `result` at all.
 */
export function preferContextBriefMemoryWarnings<T extends {readonly structuredContent: ContextBriefV1}>(
  logical: ContextBriefLogicalResultV1,
  project: (logical: ContextBriefLogicalResultV1, warningCount: number) => T,
): T {
  if (hasLinkChange(logical)) {
    // A resume brief is about its handoff, so changed decisions must not compete with it there.
    return logical.mode === 'resume'
      ? preferContextBriefMemoryWarnings(withoutLinkChange(logical), project)
      : preferLinkChanges(logical, project);
  }
  if (!EffectArray.some(logical.durableDecisions, memory => memory.outcome?.result === 'failed')) {
    return project(logical, 0);
  }
  const unaware = project(
    {
      ...logical,
      durableDecisions: EffectArray.map(logical.durableDecisions, memory =>
        memory.outcome === undefined
          ? memory
          : {...memory, outcome: {status: memory.outcome.status, summary: memory.outcome.summary}},
      ),
    },
    0,
  );
  for (let count = Math.min(failureWarningUris(logical).size, 2); count >= 0; count -= 1) {
    const aware = project(logical, count);
    if (keepsMemoriesAndTask(aware.structuredContent, unaware.structuredContent)) return aware;
  }
  return unaware;
}

/**
 * The same rule for changed links, compared with the brief without `linkChange` in its original order. The edit hook
 * must also get the memories that a step requires, and never worse ones than from that brief. Each step first requires
 * as many memories as that brief shows, then only those of the hook. Before a step is given up, the code-linked memories
 * lose their citation details and most of their excerpt.
 */
function preferLinkChanges<T extends {readonly structuredContent: ContextBriefV1}>(
  logical: ContextBriefLogicalResultV1,
  project: (logical: ContextBriefLogicalResultV1, warningCount: number) => T,
): T {
  const unaware = preferContextBriefMemoryWarnings(withoutLinkChange(logical), project);
  const unawareShown = selectContextBriefEditMemories(unaware.structuredContent);
  const demoted = reviseMemories(inEditOrder(logical), demoteUnlessCurrent);
  const forms = [demoted, reviseMemories(demoted, withoutDetails)];
  const required = selectContextBriefEditMemories(demoted);
  for (const count of new Set([Math.max(shownMemories(unaware.structuredContent), 2), 2, 1, 0])) {
    for (const form of forms) {
      const aware = project(form, count);
      const shown = selectContextBriefEditMemories(aware.structuredContent);
      const noWorseThan = (others: typeof shown) =>
        EffectArray.every(
          others,
          (other, index) => shown[index] !== undefined && compareContextBriefCodeLinks(shown[index], other) <= 0,
        );
      if (
        keepsMemoriesAndTask(aware.structuredContent, unaware.structuredContent) &&
        noWorseThan(required.slice(0, count)) &&
        noWorseThan(unawareShown)
      ) {
        return aware;
      }
    }
  }
  return unaware;
}

function shownMemories(brief: ContextBriefV1): number {
  return brief.activeHandoffs.length + brief.durableDecisions.length;
}

function keepsMemoriesAndTask(brief: ContextBriefV1, baseline: ContextBriefV1): boolean {
  return brief.task.summary === baseline.task.summary && shownMemories(brief) >= shownMemories(baseline);
}

function reviseMemories(
  logical: ContextBriefLogicalResultV1,
  revise: (memory: ContextBriefLogicalMemoryEvidenceV1) => ContextBriefLogicalMemoryEvidenceV1,
): ContextBriefLogicalResultV1 {
  return {
    ...logical,
    activeHandoffs: EffectArray.map(logical.activeHandoffs, revise),
    durableDecisions: EffectArray.map(logical.durableDecisions, revise),
  };
}

function withoutLinkChange(logical: ContextBriefLogicalResultV1): ContextBriefLogicalResultV1 {
  return reviseMemories(logical, ({linkChange: _linkChange, ...memory}) => memory);
}

function hasLinkChange(logical: ContextBriefLogicalResultV1): boolean {
  return EffectArray.some(logical.durableDecisions, memory => memory.linkChange !== undefined);
}

/**
 * The brief cuts each list from its end, so the code-linked memories that help most before an edit take the best of the
 * places that the code-linked memories hold. Other memories keep their place.
 */
function inEditOrder(logical: ContextBriefLogicalResultV1): ContextBriefLogicalResultV1 {
  const order = (memories: readonly ContextBriefLogicalMemoryEvidenceV1[]) => {
    const isLinked = (memory: ContextBriefLogicalMemoryEvidenceV1) => memory.selectionBasis === 'code-citation';
    const ordered = EffectArray.filter(memories, isLinked).sort(compareContextBriefCodeLinks);
    let next = 0;
    return EffectArray.map(memories, memory => (isLinked(memory) ? {...ordered[next++], rank: memory.rank} : memory));
  };
  return {
    ...logical,
    activeHandoffs: order(logical.activeHandoffs),
    durableDecisions: order(logical.durableDecisions),
  };
}

function isChangedOrUnproven(memory: ContextBriefLogicalMemoryEvidenceV1): boolean {
  const state = contextBriefCodeLinkState(memory);
  return memory.selectionBasis === 'code-citation' && state !== 'failed' && state !== 'current';
}

/**
 * One current relation does not make a memory current. A changed or unproven memory loses its current relations here, so
 * that it does not take the place of a fully current one. The excerpt of a changed one gets shorter by the size of
 * `linkChange`.
 */
function demoteUnlessCurrent(memory: ContextBriefLogicalMemoryEvidenceV1): ContextBriefLogicalMemoryEvidenceV1 {
  if (!isChangedOrUnproven(memory)) return memory;
  return {
    ...memory,
    cohortCodeRelations: [],
    ...(memory.linkChange === undefined ? {} : {excerpt: utf8Prefix(memory.excerpt, LINK_CHANGE_EXCERPT_BYTES)}),
  };
}

/** The shortest form of a code-linked memory. A changed or unproven one keeps only its address and its label. */
function withoutDetails(memory: ContextBriefLogicalMemoryEvidenceV1): ContextBriefLogicalMemoryEvidenceV1 {
  if (memory.selectionBasis !== 'code-citation') return memory;
  const {
    citationReceipts: _citationReceipts,
    citationSummary: _citationSummary,
    preciseStatus: _preciseStatus,
    ...brief
  } = memory;
  return {
    ...brief,
    citationDetailsOmitted: true,
    excerpt: isChangedOrUnproven(memory) ? '' : utf8Prefix(memory.excerpt, 32),
  };
}

/**
 * Require the warnings that the edit hook shows, when the required set still fits. An admitted warning keeps
 * its full excerpt. The first required set that fits wins; without room the first set stays as it is.
 */
export function admitContextBriefMemoryWarnings<T extends {readonly id: string; readonly lane: string}>(
  logical: ContextBriefLogicalResultV1,
  items: readonly T[],
  warningCount: number,
  requiredSets: readonly [readonly T[], ...(readonly (readonly T[])[])],
  compactUris: ReadonlySet<string>,
  fits: (selected: readonly T[], compact: ReadonlySet<string>) => boolean,
): {
  readonly compactUris: ReadonlySet<string>;
  readonly requiredItems: readonly T[];
  readonly warningItems: readonly T[];
} {
  const warningItems = memoryWarningItems(logical, items).slice(0, warningCount);
  if (warningItems.length > 0) {
    const ids = new Set(EffectArray.map(warningItems, item => item.id));
    const compact = new Set(EffectArray.filter([...compactUris], uri => !ids.has(uri)));
    for (const required of requiredSets) {
      const requiredItems = [...required, ...EffectArray.filter(warningItems, item => !required.includes(item))];
      if (fits(requiredItems, compact)) return {compactUris: compact, requiredItems, warningItems};
    }
  }
  return {compactUris, requiredItems: requiredSets[0], warningItems: []};
}

/**
 * With a changed memory in the brief, the code-linked memories are required in the order of the hook: when only one fits,
 * it is the first. A brief without one requires only the failures, in the order of the brief.
 */
function memoryWarningItems<T extends {readonly id: string; readonly lane: string}>(
  logical: ContextBriefLogicalResultV1,
  items: readonly T[],
): readonly T[] {
  if (!hasLinkChange(logical)) {
    const failures = failureWarningUris(logical);
    return EffectArray.filter(items, item => item.lane === 'durable-decision' && failures.has(item.id));
  }
  const linked = EffectArray.filter(
    [...logical.durableDecisions, ...logical.activeHandoffs],
    memory => memory.selectionBasis === 'code-citation',
  ).sort(compareContextBriefCodeLinks);
  return EffectArray.flatMap(linked, memory =>
    EffectArray.filter(
      items,
      item => (item.lane === 'durable-decision' || item.lane === 'handoff') && item.id === memory.uri,
    ),
  );
}

function failureWarningUris(logical: ContextBriefLogicalResultV1): ReadonlySet<string> {
  return new Set(
    EffectArray.map(
      EffectArray.filter(logical.durableDecisions, memory => contextBriefFailureWarning(memory) !== undefined),
      memory => memory.uri,
    ),
  );
}

/**
 * A long callerCwd leaves no inspect-node follow-up, so a memory read is the only next action. Put it directly after
 * the first procedure, memory and card, so later optional evidence cannot push it out. A locate brief prefers its next
 * action to the memory text, as it does with inspect-node. When these items do not all fit, the order stays unchanged.
 */
export function contextBriefPromoteMemoryRead<T extends {readonly id: string; readonly lane: string}>(
  logical: ContextBriefLogicalResultV1,
  requiredItems: readonly T[],
  optionalItems: readonly T[],
  fits: (items: readonly T[]) => boolean,
): readonly T[] {
  const next = logical.recommendedFollowUps[0];
  // A trace or impact brief answers with contracts and a source brief with excerpts, so these keep their place. Without
  // cards there is no page to continue, and the memory can be the only evidence.
  if (
    next?.operation !== 'read-memory' ||
    logical.graph.cards.length === 0 ||
    logical.scope.kind !== 'repository' ||
    logical.mode === 'trace' ||
    logical.mode === 'impact' ||
    logical.sourceDetail === true
  ) {
    return optionalItems;
  }
  const read = EffectArray.filter(optionalItems, item => item.lane === 'follow-up' && item.id === next.id);
  if (read.length === 0) return optionalItems;
  const memoryLanes = logical.mode === 'locate' ? [] : [['handoff', 'durable-decision']];
  const leads = EffectArray.flatMap([['verified-procedure'], ...memoryLanes, ['graph-card']], lanes =>
    EffectArray.some(requiredItems, item => lanes.includes(item.lane))
      ? []
      : EffectArray.filter(optionalItems, item => lanes.includes(item.lane)).slice(0, 1),
  );
  const first = [...leads, ...read];
  return fits(first) ? [...first, ...EffectArray.filter(optionalItems, item => !first.includes(item))] : optionalItems;
}

export function withStableContextBriefMemoryIdentityGap(
  logical: ContextBriefLogicalResultV1,
): ContextBriefLogicalResultV1 {
  if (logical.coverage.memory.codeAnchors === undefined) return logical;
  if (logical.mode !== 'trace' && logical.mode !== 'impact') return logical;
  const primary = EffectOption.getOrUndefined(
    EffectArray.findFirst(
      [...logical.activeHandoffs, ...logical.durableDecisions],
      memory => memory.selectionBasis === 'code-citation',
    ),
  );
  if (primary === undefined || (primary.memoryId !== undefined && isMemoryId(primary.memoryId))) return logical;
  return {
    ...logical,
    coverage: {
      ...logical.coverage,
      gaps: [
        STABLE_MEMORY_IDENTITY_UNAVAILABLE_GAP,
        ...EffectArray.filter(logical.coverage.gaps, gap => gap !== STABLE_MEMORY_IDENTITY_UNAVAILABLE_GAP),
      ],
    },
  };
}
