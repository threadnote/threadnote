import {pipe as EffectArrayPipe} from 'effect';
import {Array as EffectArray} from 'effect';
import type {CodeGraphEdge, CodeGraphQueryNode, CodeGraphQueryResult} from '@threadnote/graph/types';
import {parseCodeGraphSeedPath} from '@threadnote/graph/query/selector';
import type {ContextBriefPlanV1} from '../types.js';
import * as EffectString from 'effect/String';
import * as Effect from 'effect';

export interface ContextBriefAnchoredRepositoryGraphRequestV1 {
  readonly depth: 0 | 1;
  readonly direction: 'both' | 'incoming';
  readonly edgeLimit: number;
  readonly nodeId?: string;
  readonly nodeLimit: number;
  readonly phase: 'evidence' | 'path-resolution';
  readonly operation: 'impact' | 'neighbors';
  readonly query?: string;
  readonly seedQueries?: readonly string[];
  readonly seedQueryCount?: 1;
}

interface RankedNode {
  readonly node: CodeGraphQueryNode;
  readonly nodeRank: number;
  readonly priority: number;
  readonly requestRank: number;
}

interface RankedEdge {
  readonly edge: CodeGraphEdge;
  readonly edgeRank: number;
  readonly endpointRank: number;
  readonly priority: number;
  readonly requestRank: number;
}

/**
 * Turn exact Context Brief anchors into graph reads. Task text is intentionally absent: locate
 * resolves the selected node itself, trace walks both directions, and impact walks incoming
 * dependents. This prevents a semantic task match in repository metadata from displacing the
 * source the caller selected.
 */
export function contextBriefAnchoredRepositoryGraphRequests(
  plan: ContextBriefPlanV1['graph'],
): readonly ContextBriefAnchoredRepositoryGraphRequestV1[] {
  if (plan.codeRefs.length === 0) {
    return [];
  }
  return EffectArray.map(plan.codeRefs, ref => {
    const stableId = Effect.pipe(ref, EffectString.startsWith('cgs_'));
    return plan.mode === 'impact'
      ? {
          depth: 1,
          direction: 'incoming',
          edgeLimit: plan.edgeLimit,
          nodeLimit: plan.nodeLimit,
          operation: 'impact',
          phase: 'evidence',
          query: ref,
          ...(stableId ? {} : {seedQueries: [ref], seedQueryCount: 1 as const}),
        }
      : stableId
        ? {
            depth: plan.mode === 'locate' ? 0 : 1,
            direction: 'both',
            edgeLimit: plan.mode === 'locate' ? 1 : plan.edgeLimit,
            nodeId: ref,
            nodeLimit: plan.nodeLimit,
            operation: 'neighbors',
            phase: 'evidence',
          }
        : {
            depth: 0,
            direction: 'incoming',
            edgeLimit: 1,
            nodeLimit: plan.nodeLimit,
            operation: 'impact',
            phase: 'path-resolution',
            query: ref,
            seedQueries: [ref],
            seedQueryCount: 1,
          };
  });
}

/** Convert an exact path-resolution seed into the semantic-free both-direction trace. */
export function contextBriefResolvedPathTraceRequest(
  plan: ContextBriefPlanV1['graph'],
  nodeId: string,
): ContextBriefAnchoredRepositoryGraphRequestV1 {
  return {
    depth: 1,
    direction: 'both',
    edgeLimit: plan.edgeLimit,
    nodeId,
    nodeLimit: plan.nodeLimit,
    operation: 'neighbors',
    phase: 'evidence',
  };
}

/** Prefer the file module as the stable one-hop seed, with a symbol fallback for module-less extractors. */
export function contextBriefResolvedPathTraceSeed(
  result: CodeGraphQueryResult,
  path: string,
): CodeGraphQueryNode | undefined {
  return EffectArray.filter(result.nodes, node => node.path === path).sort(
    (left, right) =>
      Number(right.kind === 'module') - Number(left.kind === 'module') ||
      right.score - left.score ||
      compareText(left.id, right.id),
  )[0];
}

/**
 * Merge request-ordered one-hop reads without mixing graph generations. Exact anchors and source
 * modules are protected ahead of metadata properties; direct import/re-export/test contracts are
 * protected ahead of generic containment. Completion timing cannot affect the result order.
 */
export function mergeContextBriefAnchoredRepositoryGraphResults(
  plan: ContextBriefPlanV1['graph'],
  results: readonly CodeGraphQueryResult[],
  warningCount = 0,
): CodeGraphQueryResult {
  const first = results[0];
  if (first === undefined) throw new Error('No anchored Context Brief graph read completed.');
  const nodes = rankAnchoredNodes(plan, results);
  const edges = rankAnchoredEdges(results, nodes);
  const warnings = stableUnique([
    ...EffectArray.flatMap(results, result => result.warnings),
    ...(warningCount === 0
      ? []
      : [`${warningCount} anchored graph traversal(s) were unavailable; results are partial.`]),
  ]);
  const freshness = EffectArray.some(results, result => result.freshness === 'stale')
    ? 'stale'
    : EffectArray.every(results, result => result.freshness === 'current')
      ? 'current'
      : 'deferred';
  return {
    edges: edges.slice(0, plan.edgeLimit),
    freshness,
    nodes: nodes.slice(0, plan.nodeLimit),
    operation: plan.mode === 'impact' ? 'impact' : 'query',
    ...(first.projectCoverage === undefined ? {} : {projectCoverage: first.projectCoverage}),
    repository: first.repository,
    snapshot: first.snapshot,
    trust: first.trust,
    version: first.version,
    warnings,
  };
}

/**
 * A ref with lines asks who calls the callable around them: keep that callable, then its callers up to the limit, and
 * their calls. Else its importers, or one callable with many calls, would fill the cut of the merged reads. The read
 * of any other ref stays as it is.
 */
export function contextBriefLocatedCalls(
  request: ContextBriefAnchoredRepositoryGraphRequestV1,
  result: CodeGraphQueryResult,
  nodeLimit: number,
): CodeGraphQueryResult {
  if (request.query === undefined || parseCodeGraphSeedPath(request.query).lines.length === 0) return result;
  const calls = EffectArray.filter(result.edges, edge => edge.relation === 'calls');
  const targets = new Set(EffectArray.map(calls, edge => edge.targetId));
  const sources = new Set(EffectArray.map(calls, edge => edge.sourceId));
  const nodes = [
    ...EffectArray.filter(result.nodes, node => targets.has(node.id)),
    ...EffectArray.filter(result.nodes, node => sources.has(node.id) && !targets.has(node.id)),
  ].slice(0, nodeLimit);
  const kept = new Set<string | undefined>(EffectArray.map(nodes, node => node.id));
  return {...result, edges: EffectArray.filter(calls, edge => kept.has(edge.sourceId)), nodes};
}

/** Fail closed when a path trace fell through to an unrelated semantic match. */
export function contextBriefAnchoredRepositoryGraphResultMatches(
  request: ContextBriefAnchoredRepositoryGraphRequestV1,
  result: CodeGraphQueryResult,
): boolean {
  if (result.operation !== request.operation) return false;
  if (request.operation === 'neighbors') return EffectArray.some(result.nodes, node => node.id === request.nodeId);
  const exactStableId = request.query !== undefined && /^cgs_[a-f0-9]{32}$/u.test(request.query);
  const exactPathSeed =
    request.query !== undefined &&
    request.seedQueryCount === 1 &&
    request.seedQueries?.length === 1 &&
    request.seedQueries[0] === request.query;
  if (!exactStableId && !exactPathSeed) return false;
  if (request.phase === 'path-resolution') return EffectArray.some(result.nodes, node => node.path === request.query);
  return result.nodes.length > 0;
}

function rankAnchoredNodes(
  plan: ContextBriefPlanV1['graph'],
  results: readonly CodeGraphQueryResult[],
): readonly CodeGraphQueryNode[] {
  const anchorIds = new Set(
    EffectArrayPipe(plan.codeRefs, __effectArrayValues =>
      EffectArray.filter(
        __effectArrayValues,
        (ref, __effectArrayIndex) =>
          __effectArrayIndex in __effectArrayValues && Effect.pipe(ref, EffectString.startsWith('cgs_')),
      ),
    ),
  );
  const anchorPaths = new Set(
    EffectArray.filter(plan.codeRefs, ref => !Effect.pipe(ref, EffectString.startsWith('cgs_'))),
  );
  const relationshipPriorities = strongestRelationshipPriorityByNodeId(results);
  const byId = new Map<string, RankedNode>();
  for (const [requestRank, result] of results.entries()) {
    for (const [nodeRank, node] of result.nodes.entries()) {
      const ranked = {
        node,
        nodeRank,
        priority: anchoredNodePriority(plan.mode, node, anchorIds, anchorPaths, relationshipPriorities.get(node.id)),
        requestRank,
      } satisfies RankedNode;
      const current = byId.get(node.id);
      if (current === undefined || compareRankedNode(ranked, current) < 0) byId.set(node.id, ranked);
    }
  }
  return EffectArray.map([...byId.values()].sort(compareRankedNode), item => item.node);
}

function anchoredNodePriority(
  mode: ContextBriefPlanV1['mode'],
  node: CodeGraphQueryNode,
  anchorIds: ReadonlySet<string>,
  anchorPaths: ReadonlySet<string>,
  relationshipPriority: number | undefined,
): number {
  const exact = anchorIds.has(node.id) || anchorPaths.has(node.path);
  const module = node.kind === 'module';
  const directSourceRelationship = relationshipPriority === 0;
  const supportingRelationship = relationshipPriority !== undefined && relationshipPriority < 3;
  // Resume anchors come from the selected handoff, so the cited source must outrank
  // incidental task-text matches just as it does for an explicit trace or locate request.
  if (mode === 'trace' || mode === 'locate' || mode === 'resume' || mode === 'brief' || mode === 'explain') {
    if (exact && (module || anchorIds.has(node.id))) return 0;
    if (directSourceRelationship) return 1;
    if (exact) return 2;
    if (module) return 3;
    if (supportingRelationship) return 4;
    return 5;
  }
  if ((directSourceRelationship || module) && !exact) return 0;
  if (directSourceRelationship || (exact && module)) return 1;
  if (exact) return 2;
  if (supportingRelationship) return 3;
  return 4;
}

/**
 * Cards and contracts share one relevance signal. A non-module source consumer reached through an
 * import, re-export, export, or test edge must not tie with an arbitrary metadata property merely
 * because both happened to be hydrated as ordinary nodes. Structural metadata remains available
 * after the direct source neighborhood instead of being filtered out.
 */
function strongestRelationshipPriorityByNodeId(results: readonly CodeGraphQueryResult[]): ReadonlyMap<string, number> {
  const priorities = new Map<string, number>();
  for (const edge of EffectArray.flatMap(results, result => result.edges)) {
    const priority = anchoredEdgePriority(edge);
    for (const nodeId of [edge.sourceId, edge.targetId]) {
      if (nodeId === undefined) continue;
      const current = priorities.get(nodeId);
      if (current === undefined || priority < current) priorities.set(nodeId, priority);
    }
  }
  return priorities;
}

function rankAnchoredEdges(
  results: readonly CodeGraphQueryResult[],
  rankedNodes: readonly CodeGraphQueryNode[],
): readonly CodeGraphEdge[] {
  const nodeRanks = new Map(EffectArray.map(rankedNodes, (node, rank) => [node.id, rank] as const));
  const byId = new Map<string, RankedEdge>();
  for (const [requestRank, result] of results.entries()) {
    for (const [edgeRank, edge] of result.edges.entries()) {
      const ranked = {
        edge,
        edgeRank,
        endpointRank: minimumEndpointRank(edge, nodeRanks),
        priority: anchoredEdgePriority(edge),
        requestRank,
      } satisfies RankedEdge;
      const current = byId.get(edge.id);
      if (current === undefined || compareRankedEdge(ranked, current) < 0) byId.set(edge.id, ranked);
    }
  }
  return EffectArray.map([...byId.values()].sort(compareRankedEdge), item => item.edge);
}

function anchoredEdgePriority(edge: CodeGraphEdge): number {
  switch (edge.relation) {
    case 'exports':
    case 'imports':
    case 'reexports':
    case 'tests':
      return 0;
    case 'depends_on':
    case 'references':
      return 1;
    case 'calls':
    case 'configures':
    case 'constructs':
    case 'extends':
    case 'implements':
    case 'overrides':
    case 'reads_or_writes':
      return 2;
    case 'contains':
    case 'declares':
    case 'documents':
    case 'semantic_association':
      return 3;
  }
}

function compareRankedNode(left: RankedNode, right: RankedNode): number {
  return (
    left.priority - right.priority ||
    left.nodeRank - right.nodeRank ||
    left.requestRank - right.requestRank ||
    compareText(left.node.id, right.node.id)
  );
}

function compareRankedEdge(left: RankedEdge, right: RankedEdge): number {
  return (
    topCardRelationshipPriority(left) - topCardRelationshipPriority(right) ||
    left.priority - right.priority ||
    left.endpointRank - right.endpointRank ||
    left.requestRank - right.requestRank ||
    left.edgeRank - right.edgeRank ||
    compareText(left.edge.id, right.edge.id)
  );
}

function topCardRelationshipPriority(edge: RankedEdge): number {
  if (edge.endpointRank === 0 && edge.priority === 0) return 0;
  if (edge.endpointRank === 0) return 1;
  return edge.priority === 0 ? 2 : 3;
}

function minimumEndpointRank(edge: CodeGraphEdge, nodeRanks: ReadonlyMap<string, number>): number {
  return Math.min(
    edge.sourceId === undefined ? Number.MAX_SAFE_INTEGER : (nodeRanks.get(edge.sourceId) ?? Number.MAX_SAFE_INTEGER),
    edge.targetId === undefined ? Number.MAX_SAFE_INTEGER : (nodeRanks.get(edge.targetId) ?? Number.MAX_SAFE_INTEGER),
  );
}

function stableUnique(values: readonly string[]): readonly string[] {
  return [...new Set(values)];
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}
