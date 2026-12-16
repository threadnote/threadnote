import {isSafeInteger as checkedIsSafeInteger} from '@threadnote/platform/validation';
import {Array as EffectArray, Option as EffectOption} from 'effect';
import {Predicate} from 'effect';
import {
  CONTEXT_BRIEF_SOURCE_MAXIMUM_COVERED_REFS,
  type ContextBriefGraphCardV1,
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

function showsLocation(source: ContextBriefSourceExcerptV1, location: SourceLocation): boolean {
  return (
    source.repositoryKey === location.repositoryKey &&
    source.path === location.path &&
    source.startLine <= location.line &&
    location.line <= source.endLine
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
  const named =
    shown.length < locations.length
      ? EffectArray.join(
          EffectArray.map(shown, location => `${location.path}:${location.line}`),
          '; ',
        )
      : shown.length === 1
        ? 'this location'
        : 'these locations';
  // The answer is already bounded and may end with a whole path, so the signal is appended without a cut.
  return `${answer} Source of ${named} is included in full.`;
}

/** Cards that the answer line can name. */
const CONTEXT_BRIEF_NAMED_CARDS = 2;

/**
 * Keep the excerpts of the follow-up reads for the cards that they show, and put all excerpts in card order. This
 * happens only when a card that the answer names gets its source; other briefs keep the excerpts of the task read. The
 * head of a file holds mostly imports, so a follow-up read adds none for a module card. `maximumBytes` is the
 * allowance of one read: the first excerpt is cut, to half of it at most, only to leave room for the second.
 */
export function withContextBriefCardSources(
  graph: ContextBriefGraphEvidenceV1,
  followUps: readonly ContextBriefGraphEvidenceV1[],
  maximumBytes: number,
): ContextBriefGraphEvidenceV1 {
  const own = graph.sourceExcerpts ?? [];
  const all = [...own, ...EffectArray.flatMap(followUps, read => read.sourceExcerpts ?? [])];
  const sourceOf = (card: ContextBriefGraphCardV1) =>
    EffectArray.filter(
      card.symbol.kind === 'module' ? own : all,
      source => source.coveredGraphRefs.includes(card.ref) && showsLocation(source, {...card, ...card.symbol}),
    ).slice(0, 1);
  if (EffectArray.flatMap(graph.cards.slice(0, CONTEXT_BRIEF_NAMED_CARDS), sourceOf).length === 0) return graph;
  const ordered: ContextBriefSourceExcerptV1[] = [];
  for (const source of [...EffectArray.flatMap(graph.cards, sourceOf), ...own])
    if (
      !EffectArray.some(
        ordered,
        other => other.path === source.path && other.startLine <= source.endLine && source.startLine <= other.endLine,
      )
    )
      ordered.push(source);
  const second = ordered[1] === undefined ? 0 : Buffer.byteLength(ordered[1].content, 'utf8');
  let remaining = maximumBytes;
  const sourceExcerpts = EffectArray.flatMap(ordered, (source, index) => {
    const reserved = index === 0 ? Math.min(second, Math.floor(maximumBytes / 2)) : 0;
    const cut = cutSourceExcerpt(source, remaining - reserved) ?? cutSourceExcerpt(source, remaining);
    remaining -= cut === undefined ? 0 : Buffer.byteLength(cut.content, 'utf8');
    return cut === undefined ? [] : [cut];
  });
  return {...graph, sourceExcerpts};
}

/** The whole lines of an excerpt that fit, or nothing. */
function cutSourceExcerpt(
  source: ContextBriefSourceExcerptV1,
  maximumBytes: number,
): ContextBriefSourceExcerptV1 | undefined {
  if (Buffer.byteLength(source.content, 'utf8') <= maximumBytes) return source;
  const lines = EffectString.split('\n')(source.content);
  for (let count = lines.length - 1; count > 0; count -= 1) {
    const content = EffectArray.join(lines.slice(0, count), '\n');
    if (Buffer.byteLength(content, 'utf8') <= maximumBytes)
      return {...source, content, endLine: source.startLine + count - 1, truncated: true};
  }
  return undefined;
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
