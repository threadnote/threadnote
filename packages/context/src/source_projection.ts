import {isSafeInteger as checkedIsSafeInteger} from '@threadnote/platform/validation';
import {Array as EffectArray, Option as EffectOption} from 'effect';
import {Predicate} from 'effect';
import {
  CONTEXT_BRIEF_SOURCE_MAXIMUM_COVERED_REFS,
  type ContextBriefGraphEvidenceV1,
  type ContextBriefLogicalResultV1,
  type ContextBriefSourceExcerptV1,
  type ContextBriefV1,
} from './types.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';

type ProjectionItemLike = {
  readonly id: string;
  readonly lane: string;
  readonly laneRank: number;
  readonly priority: number;
};

type SourceProjectionItem = ProjectionItemLike & {readonly lane: 'source-excerpt'};

export const CONTEXT_BRIEF_SOURCE_EXCERPT_BUDGET_GAP = 'graph-source-excerpt-omitted-for-budget';

export const CONTEXT_BRIEF_AGENT_VIEW_SOURCE_EXCERPT_FIELD_POLICY = {
  content: 'agent-view',
  coveredGraphRefs: 'agent-view',
  endLine: 'agent-view',
  evidenceKind: 'agent-view',
  freshness: 'agent-view',
  id: 'represented',
  path: 'agent-view',
  repositoryKey: 'agent-view',
  snapshotIdentity: 'agent-view',
  startLine: 'agent-view',
  truncated: 'agent-view',
} as const satisfies Readonly<Record<keyof ContextBriefSourceExcerptV1, 'agent-view' | 'audit-only' | 'represented'>>;

interface SourceLocation {
  readonly line: number;
  readonly path: string;
  readonly repositoryKey: string;
}

/** The excerpt contains the line of the location. */
export function showsLocation(source: ContextBriefSourceExcerptV1, location: SourceLocation): boolean {
  return (
    source.repositoryKey === location.repositoryKey &&
    source.path === location.path &&
    source.startLine <= location.line &&
    location.line <= source.endLine
  );
}

export function contextBriefLocationList(locations: readonly Pick<SourceLocation, 'line' | 'path'>[]): string {
  return EffectArray.join(
    EffectArray.map(locations, ({line, path}) => `${path}:${line}`),
    '; ',
  );
}

/**
 * Say which of the locations that the answer names have their source in the brief, so an agent does not read them
 * again. A cut excerpt does not count: its own marker names the next unread line.
 */
export function contextBriefAnswerWithSourceReadSignal(
  brief: ContextBriefV1,
  answer: string,
  locations: readonly SourceLocation[],
): string {
  const shown = EffectArray.filter(locations, location =>
    EffectArray.some(brief.graph.sources ?? [], source => !source.truncated && showsLocation(source, location)),
  );
  if (shown.length === 0) return answer;
  const named = shown.length < locations.length ? contextBriefLocationList(shown) : 'each location';
  // The answer is already bounded and may end with a whole path, so the signal is appended without a cut.
  return `${answer} Source of ${named} is included in full.`;
}

/**
 * Add source to a finished brief for the cards that it shows, best card first, from all the excerpts that its graph
 * reads returned. Only free budget is used: `fits` measures the whole brief, so an excerpt is cut or left out before
 * any other evidence. A complete excerpt of a card wins over a cut one, then the longer one, and may replace a shown
 * excerpt that it contains. The head of a module holds mostly imports, so a module card gets none.
 */
export function withContextBriefCardSources(
  brief: ContextBriefV1,
  graph: ContextBriefGraphEvidenceV1,
  fits: (brief: ContextBriefV1) => boolean,
): ContextBriefV1 {
  if (graph.followUpExcerpts === undefined) return brief;
  const read = [...(graph.sourceExcerpts ?? []), ...graph.followUpExcerpts];
  const withSources = (sources: readonly ContextBriefSourceExcerptV1[]): ContextBriefV1 => {
    const {sourceExcerpts: before = 0, ...others} = brief.coverage.omissions;
    // An unused excerpt of a follow-up read is no loss, so only those of the task read count.
    const omitted = EffectArray.filter(
      graph.sourceExcerpts ?? [],
      source => !EffectArray.some(sources, shown => showsLocation(shown, {...source, line: source.startLine})),
    ).length;
    const omittedItems = brief.output.omittedItems - before + omitted;
    return {
      ...brief,
      coverage: {
        ...brief.coverage,
        omissions: {...others, ...(omitted === 0 ? {} : {sourceExcerpts: omitted})},
      },
      graph: {...brief.graph, sources},
      output: {
        ...brief.output,
        omittedItems,
        returnedItems: brief.output.returnedItems - (brief.graph.sources?.length ?? 0) + sources.length,
        truncated: omittedItems > 0,
      },
    };
  };
  let sources = brief.graph.sources ?? [];
  for (const card of brief.graph.cards) {
    if (card.symbol.kind === 'module') continue;
    const best = EffectArray.filter(
      read,
      source => source.coveredGraphRefs.includes(card.ref) && showsLocation(source, {...card, ...card.symbol}),
    ).sort((left, right) => Number(left.truncated) - Number(right.truncated) || right.endLine - left.endLine)[0];
    if (best === undefined) continue;
    const overlapping = EffectArray.filter(
      sources,
      shown => shown.path === best.path && shown.startLine <= best.endLine && best.startLine <= shown.endLine,
    );
    const others = EffectArray.filter(sources, shown => !overlapping.includes(shown));
    for (let lines = best.endLine - best.startLine + 1; lines > 0; lines -= 1) {
      const source = cutContextBriefSourceExcerpt(best, lines);
      // A shown excerpt gives way only to one that shows more of the same lines.
      if (EffectArray.some(overlapping, shown => source.startLine > shown.startLine || source.endLine <= shown.endLine))
        break;
      const next = [...others, source];
      if (!fits(withSources(next))) continue;
      sources = next;
      break;
    }
  }
  return sources === brief.graph.sources || sources.length === 0 ? brief : withSources(sources);
}

/** The first `lines` lines of an excerpt. */
export function cutContextBriefSourceExcerpt(
  source: ContextBriefSourceExcerptV1,
  lines: number,
): ContextBriefSourceExcerptV1 {
  const content = EffectString.split('\n')(source.content);
  return lines >= content.length
    ? source
    : {
        ...source,
        content: EffectArray.join(content.slice(0, lines), '\n'),
        endLine: Math.min(source.endLine, source.startLine + lines - 1),
        truncated: true,
      };
}

/**
 * A current code-linked memory leads a non-locate brief; the source excerpt then only supplements it, like a later
 * graph card. A locate brief answers with locations, so its excerpt and covering card stay required.
 */
function memoryLeadsSource(logical: ContextBriefLogicalResultV1): boolean {
  return (
    logical.mode !== 'locate' &&
    EffectArray.some(
      [...logical.activeHandoffs, ...logical.durableDecisions],
      memory =>
        memory.selectionBasis === 'code-citation' &&
        EffectArray.some(
          memory.cohortCodeRelations ?? memory.codeRelations ?? [],
          relation => relation.status === 'exact' || relation.status === 'relocated',
        ),
    )
  );
}

export function contextBriefSourceProjectionItems(
  logical: ContextBriefLogicalResultV1,
): readonly SourceProjectionItem[] {
  const priority = memoryLeadsSource(logical) ? 2 : 0;
  return EffectArray.map(logical.graph.sourceExcerpts ?? [], source => ({
    id: source.id,
    lane: 'source-excerpt',
    laneRank: Math.min(
      ...EffectArray.map(
        source.coveredGraphRefs,
        ref =>
          EffectOption.getOrUndefined(EffectArray.findFirst(logical.graph.cards, card => card.ref === ref))?.rank ??
          source.startLine,
      ),
    ),
    priority,
  }));
}

export function requiredContextBriefSourceProjectionItems<T extends ProjectionItemLike>(
  logical: ContextBriefLogicalResultV1,
  items: readonly T[],
): readonly T[] {
  const source = logical.graph.sourceExcerpts?.[0];
  if (source === undefined || memoryLeadsSource(logical)) return [];
  const sourceItem = EffectOption.getOrUndefined(
    EffectArray.findFirst(items, item => item.lane === 'source-excerpt' && item.id === source.id),
  );
  if (sourceItem === undefined) return [];
  const card = EffectOption.getOrUndefined(
    EffectArray.findFirst(
      logical.graph.cards,
      __effectArrayValue => !!(candidate => source.coveredGraphRefs.includes(candidate.ref))(__effectArrayValue),
    ),
  );
  const contract = EffectOption.getOrUndefined(
    EffectArray.findFirst(
      logical.graph.contracts,
      __effectArrayValue =>
        !!(candidate =>
          source.coveredGraphRefs.includes(candidate.sourceRef) ||
          source.coveredGraphRefs.includes(candidate.targetRef))(__effectArrayValue),
    ),
  );
  const evidenceItem =
    card === undefined
      ? contract === undefined
        ? undefined
        : EffectOption.getOrUndefined(
            EffectArray.findFirst(items, item => item.lane === 'graph-contract' && item.id === contract.id),
          )
      : EffectOption.getOrUndefined(
          EffectArray.findFirst(items, item => item.lane === 'graph-card' && item.id === card.id),
        );
  return evidenceItem === undefined ? [] : [evidenceItem, sourceItem];
}

export function selectContextBriefProjectedSources(
  logical: ContextBriefLogicalResultV1,
  selectedSourceIds: ReadonlySet<string> | undefined,
  retainedGraphRefs: ReadonlySet<string>,
): readonly ContextBriefSourceExcerptV1[] {
  const sourceExcerpts = logical.graph.sourceExcerpts ?? [];
  return EffectArray.filter(
    sourceExcerpts,
    (source, __effectArrayIndex) =>
      __effectArrayIndex in sourceExcerpts &&
      selectedSourceIds?.has(source.id) === true &&
      EffectArray.some(source.coveredGraphRefs, ref => retainedGraphRefs.has(ref)),
  );
}

export function withAdjustedContextBriefSourceExcerpt(
  logical: ContextBriefLogicalResultV1,
  sourceId: string,
  source: ContextBriefSourceExcerptV1,
): ContextBriefLogicalResultV1 {
  return {
    ...logical,
    graph: {
      ...logical.graph,
      sourceExcerpts: EffectArray.map(logical.graph.sourceExcerpts ?? [], candidate =>
        candidate.id === sourceId ? source : candidate,
      ),
    },
  };
}

export function contextBriefSourceExcerptOmissionCount(logical: ContextBriefLogicalResultV1, returned = 0): number {
  return (
    (logical.graph.sourceExcerpts?.length ?? 0) -
    returned +
    (logical.coverage.gaps.includes(CONTEXT_BRIEF_SOURCE_EXCERPT_BUDGET_GAP) ? 1 : 0)
  );
}

export function validateContextBriefSourceExcerpt(value: unknown, index: number): void {
  const label = `graph.sources[${index}]`;
  if (!Predicate.isObject(value)) throw invalid(`${label} must be an object`);
  assertKeys(
    value,
    [
      'content',
      'coveredGraphRefs',
      'endLine',
      'evidenceKind',
      'freshness',
      'id',
      'path',
      'repositoryKey',
      'snapshotIdentity',
      'startLine',
      'truncated',
    ],
    label,
  );
  if (
    typeof value.content !== 'string' ||
    !stringArray(value.coveredGraphRefs) ||
    value.coveredGraphRefs.length === 0 ||
    value.coveredGraphRefs.length > CONTEXT_BRIEF_SOURCE_MAXIMUM_COVERED_REFS ||
    !EffectArray.every(value.coveredGraphRefs, ref => /^cgs_(?:[0-9a-f]{32}|[0-9a-f]{40}|[0-9a-f]{64})$/u.test(ref)) ||
    !positiveInteger(value.startLine) ||
    !positiveInteger(value.endLine) ||
    value.endLine < value.startLine ||
    !['current-dirty-overlay', 'graph-snapshot'].includes(String(value.evidenceKind)) ||
    value.freshness !== 'fresh' ||
    typeof value.id !== 'string' ||
    typeof value.path !== 'string' ||
    typeof value.repositoryKey !== 'string' ||
    !['current-clean', 'current-dirty-overlay'].includes(String(value.snapshotIdentity)) ||
    typeof value.truncated !== 'boolean'
  ) {
    throw invalid(`${label} is invalid`);
  }
}

function assertKeys(value: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const allowedKeys = new Set(allowed);
  const unsupported = EffectArray.filter(EffectRecord.keys(value), key => !allowedKeys.has(key));
  if (unsupported.length > 0) throw invalid(`${label} has unsupported field ${JSON.stringify(unsupported.sort()[0])}`);
}

function positiveInteger(value: unknown): value is number {
  return checkedIsSafeInteger(value) && value > 0;
}

function stringArray(value: unknown): value is readonly string[] {
  return EffectArray.isArray(value) && EffectArray.every(value, item => typeof item === 'string');
}

function invalid(message: string): Error {
  return new Error(`Invalid Context Brief projection: ${message}.`);
}
