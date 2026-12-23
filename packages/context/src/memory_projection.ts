import {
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
import {CONTEXT_BRIEF_NO_PROJECT_MEMORY_GAP} from './memory-evidence.js';
import {CONTEXT_BRIEF_SOURCE_EXCERPT_BUDGET_GAP} from './source_projection.js';
import {utf8Prefix} from './projection_text.js';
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

export function contextBriefResumeFocusUri(logical: ContextBriefLogicalResultV1): string | undefined {
  if (logical.mode !== 'resume' || logical.activeHandoffs.length !== 1 || logical.stalenessAndConflicts.length !== 0) {
    return undefined;
  }
  const handoff = logical.activeHandoffs[0];
  return handoff !== undefined && isContextBriefExactCurrentContinuation(handoff) ? handoff.uri : undefined;
}

/**
 * Where a coverage gap stands when the output is bounded. A read that stopped early or failed comes first. Then
 * come the gaps that say why evidence is missing or weak: a spent budget, no project memory, no ready graph
 * (the other graph gaps follow from it), weak leads, a ref outside the scope. The rest keep their own order,
 * but a missing line of test files never takes the place of another gap.
 */
export function contextBriefCoverageGapRank(gap: string, rank: number, count: number): number {
  if (CONTEXT_BRIEF_GRAPH_READ_INCOMPLETE_GAPS.includes(gap)) return rank - 2 * count;
  if (gap === CONTEXT_BRIEF_LEXICAL_TEST_SCAN_GAP) return rank + count;
  const leading =
    EffectString.endsWith('-budget-exhausted')(gap) ||
    gap === CONTEXT_BRIEF_NO_PROJECT_MEMORY_GAP ||
    gap === CONTEXT_BRIEF_GRAPH_READY_SNAPSHOT_MISSING_GAP ||
    gap === CONTEXT_BRIEF_GRAPH_WEAK_MATCH_GAP ||
    gap === CONTEXT_BRIEF_OUTSIDE_PROJECT_GRAPH_GAP;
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
  if (input.logical.graph.codeGraphOff === true) {
    if (retainedMemories.length === 0)
      return (input.logical.graph.lexicalHits?.length ?? 0) === 0 ? 'no-match' : 'partial';
    if (EffectArray.some(retainedMemories, memory => memory.freshness === 'stale')) return 'degraded';
    const continued =
      input.logical.mode !== 'resume' ||
      EffectArray.some(retainedMemories, memory => memory.continuationCard !== undefined);
    return continued &&
      EffectArray.every(retainedMemories, memory => memory.freshness === 'fresh') &&
      EffectArray.every(input.gaps, isContextBriefLexicalGap)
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

export function requiredContextBriefAgentMemoryItem<T extends {readonly id: string; readonly lane: string}>(
  logical: ContextBriefLogicalResultV1,
  items: readonly T[],
  responseFormat: ContextBriefResponseFormat,
): T | undefined {
  if (logical.mode === 'resume') {
    return EffectOption.getOrUndefined(
      EffectArray.findFirst(
        items,
        item =>
          (item.lane === 'handoff' || item.lane === 'durable-decision') &&
          contextBriefRelationshipMemoryByUri(logical, item.id)?.continuationCard !== undefined,
      ),
    );
  }
  if (responseFormat !== 'agent' || logical.mode !== 'explain' || logical.coverage.memory.codeAnchors !== undefined) {
    return undefined;
  }
  return EffectOption.getOrUndefined(
    EffectArray.findFirst(items, item => item.lane === 'handoff' || item.lane === 'durable-decision'),
  );
}

/** A code excerpt is at most 96 bytes in both channels, and `linkChange` takes up to 26 bytes in one of them. */
const LINK_CHANGE_EXCERPT_BYTES = 83;

/**
 * Failed outcomes and changed links must not cost the brief a memory or its task summary, compared with the brief that
 * does not know them: two warnings, then one, then none. Changed memories then also lose their excerpt. At the end there
 * is no `linkChange`, and then no `result` at all.
 */
export function preferContextBriefMemoryWarnings<T extends {readonly structuredContent: ContextBriefV1}>(
  logical: ContextBriefLogicalResultV1,
  project: (logical: ContextBriefLogicalResultV1, warningCount: number) => T,
): T {
  if (EffectArray.some(logical.durableDecisions, memory => memory.linkChange !== undefined)) {
    const unaware = preferContextBriefMemoryWarnings(
      reviseMemories(logical, ({linkChange: _linkChange, ...memory}) => memory),
      project,
    );
    const short = reviseMemories(logical, memory =>
      memory.linkChange === undefined ? memory : {...memory, excerpt: ''},
    );
    // The last form requires no pair of current memories: a pair that does not fit can leave no memory at all.
    const candidates = [
      reviseMemories(logical, withoutCurrentCohort),
      short,
      reviseMemories(short, memory => ({...memory, cohortCodeRelations: []})),
    ];
    for (const candidate of candidates) {
      const aware = projectMemoryWarnings(candidate, unaware, project, 1);
      if (aware !== undefined) return aware;
    }
    return unaware;
  }
  if (!EffectArray.some(logical.durableDecisions, memory => memory.outcome?.result === 'failed')) {
    return project(logical, 0);
  }
  const unaware = project(
    reviseMemories(logical, memory =>
      memory.outcome === undefined
        ? memory
        : {...memory, outcome: {status: memory.outcome.status, summary: memory.outcome.summary}},
    ),
    0,
  );
  return projectMemoryWarnings(logical, unaware, project) ?? unaware;
}

function projectMemoryWarnings<T extends {readonly structuredContent: ContextBriefV1}>(
  logical: ContextBriefLogicalResultV1,
  unaware: T,
  project: (logical: ContextBriefLogicalResultV1, warningCount: number) => T,
  minimumShown = 0,
): T | undefined {
  const shown = ({structuredContent}: T) =>
    structuredContent.activeHandoffs.length + structuredContent.durableDecisions.length;
  for (let count = Math.min(memoryWarningUris(logical).size, 2); count >= 0; count -= 1) {
    const aware = project(logical, count);
    const keepsTask = aware.structuredContent.task.summary === unaware.structuredContent.task.summary;
    if (keepsTask && shown(aware) >= Math.max(shown(unaware), minimumShown)) return aware;
  }
  return undefined;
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

/** One current relation does not make a memory current, so it must not take the place of a fully current one. */
function withoutCurrentCohort(memory: ContextBriefLogicalMemoryEvidenceV1): ContextBriefLogicalMemoryEvidenceV1 {
  const state = contextBriefCodeLinkState(memory);
  if (memory.selectionBasis !== 'code-citation' || state === 'failed' || state === 'current') return memory;
  return {
    ...memory,
    cohortCodeRelations: [],
    ...(memory.linkChange === undefined ? {} : {excerpt: utf8Prefix(memory.excerpt, LINK_CHANGE_EXCERPT_BYTES)}),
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
  const uris = memoryWarningUris(logical);
  const warningItems = EffectArray.filter(
    items,
    item => (item.lane === 'durable-decision' || item.lane === 'handoff') && uris.has(item.id),
  ).slice(0, warningCount);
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

/** A changed memory is a warning only when the edit hook shows it; a current memory before it is then required too. */
function memoryWarningUris(logical: ContextBriefLogicalResultV1): ReadonlySet<string> {
  const shown = selectContextBriefEditMemories(logical);
  const warnings = EffectArray.some(shown, memory => memory.linkChange !== undefined)
    ? shown
    : EffectArray.filter(logical.durableDecisions, memory => contextBriefFailureWarning(memory) !== undefined);
  return new Set(EffectArray.map(warnings, memory => memory.uri));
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
