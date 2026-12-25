import {recallResumeWords} from '@threadnote/recall/task_words';
import {deferRecallReadMaintenance} from '../recall/read_maintenance.js';
import {Array as EffectArray} from 'effect';
import {
  contextBriefCodeLinkRecallGaps,
  mapContextBriefCodeLinkMatches,
  unavailableContextBriefCodeLinkedMemoryEvidence,
  unavailableContextBriefCodeLinkedMemoryEvidenceAfterCapture,
  unresolvedContextBriefCodeAnchorOrdinals,
  contextBriefMemoryUriScope,
  contextBriefMemoryRecordIsEligible,
  contextBriefMemoryCandidate,
  stableUnique,
} from '@threadnote/context/memory-evidence';
export * from '@threadnote/context/memory-evidence';
import {Clock, Effect, FileSystem, Option, Path, Result, Schedule, Schema} from 'effect';
import {
  boundedMemoryAuthority,
  boundedMemoryTrust,
  canonicalMemoryDocumentContent,
  type MemoryRecord,
} from '@threadnote/memory/document';
import {parseCandidateReview} from '@threadnote/memory/candidate';
import {hasTopicMaintenanceEnrollment} from '@threadnote/memory/topic-maintenance';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {readSeedManifest, resolveWorkset} from '@threadnote/workspace/manifest';
import {readMemoryRecordsByUri} from '../memory/index.js';
import {captureMemoryCodeCitations, MemoryCodeCitationCaptureError} from '@threadnote/context/citation/capture';

import {isMemoryId} from '@threadnote/memory/identity-alias';
import {hasLocalMemoryNotes} from '@threadnote/memory/local-path';
import {isWorkflowCloseout} from '@threadnote/memory/workflow-record';
import {resourceIdIsWithin} from '@threadnote/store/resource-id';

import {readRecallCodeLinks, readRecallMemoryIdentities} from '@threadnote/recall/index';
import {
  deriveRecallEligibilityPolicy,
  recallCandidateIsEligible,
  normalizeRecallProject,
  normalizeRecallProjectNames,
  type RecallEligibilityPolicy,
} from '@threadnote/recall/eligibility';
import {classifyMemoryIdentityCandidates} from '@threadnote/recall/memory/identity';
import {supersededRecallMemoryIds} from '@threadnote/recall/rank';
import {readRecallSupersedesEdges} from '@threadnote/recall/runtime';
import {resolveWorkspaceRepoName} from '../utils.js';
import {branchesNamedIn, selectProjectMemoryPointers} from '../memory/project_pointers.js';
import {resolveConfiguredCheckoutProjects} from '../memory/recall_scope.js';
import {codeGraphEnabled, type RuntimeConfig} from '@threadnote/workspace/config';
import {recallCodePathAnchor} from '../recall/code_refs.js';
import type {ReadDeadline} from '@threadnote/platform/read_deadline';
import {rankContextBriefMemories} from './memory_ranking.js';
import type {
  ContextBriefMemoryCandidateV1,
  ContextBriefMemoryRetrievalV1,
  ContextBriefPlanV1,
  ContextBriefScopeV1,
} from '@threadnote/context/types';
/**
 * Pool of the ranked read: it loads, checks and ranks ten times this number, which is most of the time of a warm brief.
 * It does not cut the ranked list; `candidateLimit` does.
 */
const RANKED_READ_POOL_LIMIT = 12;
/** A vague resume task takes its handoffs from the pool, where many memories can share a word with it. */
const RESUME_RANKED_READ_POOL_LIMIT = 24;
/** Uncited projectless memories are dropped after the ranked read. */
const REPOSITORY_CITATION_RANKED_READ_POOL_LIMIT = 48;
const CONTEXT_BRIEF_CODE_ANCHOR_READ_RETRIES = 2;
const CONTEXT_BRIEF_CODE_ANCHOR_RETRY_MILLISECONDS = 25;
import {
  CONTEXT_BRIEF_BRANCH_HANDOFF_GAP,
  CONTEXT_BRIEF_NO_MATCHING_PROJECT_MEMORY_GAP,
  CONTEXT_BRIEF_NO_MATCHING_WORDS_GAP,
  CONTEXT_BRIEF_NO_STORED_NOTES_GAP,
  CONTEXT_BRIEF_ONE_WORD_FIT,
  CONTEXT_BRIEF_WEAK_HANDOFF_GAP,
  contextBriefResumeTaskAlignmentScore,
  contextBriefOtherBranchHandoffGap,
  unavailableContextBriefMemoryEvidence,
} from '@threadnote/context/memory-evidence';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const THREADNOTE_MEMORY_URI = /^threadnote:\/\/user\/[^/]+\/memories\//u;

type ContextBriefMemoryScopeResolution =
  | {
      readonly kind: 'repository';
      readonly project?: string;
      /** False when the manifest configures no project for this checkout; undefined when unknown. */
      readonly configured?: boolean;
      /** A selected graph scope: its name is a memory project too, next to the repository project. */
      readonly graphScope?: string;
    }
  | {readonly kind: 'workset'; readonly projects?: readonly string[]};

/** One service type for the memory sources of a compiler, which infers it from all of them together. */
export type ContextBriefMemorySource = Effect.Effect<
  ContextBriefMemoryRetrievalV1,
  unknown,
  | Effect.Services<ReturnType<typeof retrieveContextBriefCodeLinkedMemoryEvidence>>
  | Effect.Services<ReturnType<typeof retrieveContextBriefMemoryEvidence>>
>;

/** Derive a fail-closed project boundary for Context Brief memory retrieval. */
export function contextBriefMemoryEligibilityPolicy(
  scope: ContextBriefScopeV1,
  query: string,
  resolution: ContextBriefMemoryScopeResolution,
): {
  readonly gap?: string;
  readonly policy: RecallEligibilityPolicy;
  /** The one project of this scope; the ranker prefers its memories. */
  readonly project?: string;
  /** Projectless memories must cite this repository: no configured project vouches for them. */
  readonly repositoryCitationRequired?: true;
} {
  if (scope.kind === 'repository') {
    const graphScope = resolution.kind === 'repository' ? resolution.graphScope : undefined;
    const project =
      scope.project ?? (resolution.kind === 'repository' ? (resolution.project ?? graphScope) : undefined);
    const policy = deriveRecallEligibilityPolicy({
      originalQuery: query,
      ...(scope.project === undefined
        ? project === undefined
          ? {}
          : {workspaceProjects: graphScope === undefined || graphScope === project ? [project] : [project, graphScope]}
        : {explicitProject: scope.project}),
    });
    return project === undefined
      ? {
          gap: 'memory-project-scope-unavailable',
          policy: projectlessOnlyRecallEligibility(policy),
        }
      : scope.project === undefined &&
          graphScope === undefined &&
          resolution.kind === 'repository' &&
          resolution.configured === false
        ? {policy, project, repositoryCitationRequired: true}
        : {policy, project};
  }

  if (resolution.kind !== 'workset' || resolution.projects === undefined) {
    return {
      gap: 'memory-workset-scope-unavailable',
      policy: projectlessOnlyRecallEligibility(deriveRecallEligibilityPolicy({originalQuery: query})),
    };
  }
  const members = normalizeRecallProjectNames(resolution.projects);
  const explicitProject = scope.project === undefined ? undefined : normalizeRecallProjectNames([scope.project])[0];
  const selectedMembers =
    explicitProject === undefined ? members : EffectArray.filter(members, project => explicitProject === project);
  return {
    policy: deriveRecallEligibilityPolicy({originalQuery: query, worksetProjectNames: selectedMembers}),
  };
}

export const contextBriefMemoryEligibility = Effect.fn('contextBrief.resolveMemoryEligibility')(function* (
  config: RuntimeConfig,
  scope: ContextBriefScopeV1,
  query: string,
) {
  if (scope.kind === 'repository') {
    const graphScope = scope.project === undefined ? undefined : yield* graphScopeName(config, scope.project);
    if (graphScope === undefined) return yield* repositoryMemoryEligibility(config, scope, query);
    const {project: _graphScope, ...repositoryScope} = scope;
    return yield* repositoryMemoryEligibility(config, repositoryScope, query, graphScope);
  }
  const resolved = yield* resolveWorkset(config.manifestPath, scope.name).pipe(Effect.option);
  const projects =
    resolved._tag === 'Some' && resolved.value !== undefined
      ? EffectArray.map(resolved.value.projects, project => project.name)
      : undefined;
  return contextBriefMemoryEligibilityPolicy(scope, query, {kind: 'workset', projects});
});

/**
 * A graph scope (a configured project with a graph block) selects a part of the repository's code graph, not a
 * memory namespace: memories of this repository are stored under its repository project. A scope name therefore
 * recalls the repository's memories and the memories stored under the scope name.
 */
const graphScopeName = Effect.fn('contextBrief.graphScopeName')(function* (config: RuntimeConfig, project: string) {
  const named = normalizeRecallProject(project);
  const manifest = yield* readSeedManifest(config.manifestPath).pipe(Effect.option);
  if (manifest._tag === 'None' || manifest.value === undefined || named === undefined) return undefined;
  const entry = EffectArray.findFirst(manifest.value.projects, entry => normalizeRecallProject(entry.name) === named);
  return Option.isSome(entry) && entry.value.graph !== undefined ? entry.value.name : undefined;
});

type RepositoryScope = Extract<ContextBriefScopeV1, {readonly kind: 'repository'}>;

const repositoryMemoryEligibility = Effect.fn('contextBrief.repositoryMemoryEligibility')(function* (
  config: RuntimeConfig,
  scope: RepositoryScope,
  query: string,
  graphScope?: string,
) {
  const project =
    scope.project ??
    (yield* resolveWorkspaceRepoName({cwd: scope.callerCwd, includeProcessCwd: false}).pipe(
      Effect.option,
      Effect.map(Option.getOrUndefined),
    ));
  const configured =
    scope.project === undefined
      ? Option.getOrUndefined(
          yield* resolveConfiguredCheckoutProjects(config.manifestPath, scope.callerCwd).pipe(
            Effect.map(projects => projects.length > 0),
            Effect.option,
          ),
        )
      : true;
  return contextBriefMemoryEligibilityPolicy(scope, query, {
    kind: 'repository',
    project,
    ...(configured === undefined ? {} : {configured}),
    ...(graphScope === undefined ? {} : {graphScope}),
  });
});

/**
 * A projectless memory whose code citations all name other remote repositories belongs to another project; it only
 * crowds this repository's brief. Only remote identities are compared: a local identity changes when a remote is
 * added or a clone moves, so a local or mixed citation never drops a memory. Uncited memories stay.
 */
export function memoryCitesOnlyOtherRepositories(
  metadata: {
    readonly kind?: string;
    readonly project?: string;
    readonly codeCitations?: readonly {readonly repositoryId: string; readonly repositoryIdentityKind?: string}[];
  },
  repositoryId: string | undefined,
): boolean {
  const citations = metadata.codeCitations ?? [];
  return (
    repositoryId !== undefined &&
    EffectArray.every(citations, citation => citation.repositoryIdentityKind === 'remote') &&
    metadata.kind !== 'preference' &&
    normalizeRecallProject(metadata.project) === undefined &&
    citations.length > 0 &&
    EffectArray.every(citations, citation => citation.repositoryId !== repositoryId)
  );
}

/**
 * In a repository without a configured project, a projectless memory is relevant only when it cites this repository.
 * Project memories keep their normal eligibility, and preferences stay global guidance.
 */
export function memoryLacksRepositoryCitation(
  metadata: {
    readonly kind?: string;
    readonly project?: string;
    readonly codeCitations?: readonly {readonly repositoryId: string; readonly repositoryIdentityKind?: string}[];
  },
  repositoryId: string | undefined,
): boolean {
  if (metadata.kind === 'preference' || normalizeRecallProject(metadata.project) !== undefined) return false;
  return (
    repositoryId === undefined ||
    !EffectArray.some(metadata.codeCitations ?? [], citation => citation.repositoryId === repositoryId)
  );
}

function projectlessOnlyRecallEligibility(policy: RecallEligibilityPolicy): RecallEligibilityPolicy {
  return policy.kind === 'candidate-policy' ? {...policy, projects: {mode: 'projectless-only'}} : policy;
}

/** Local retrieval in the order of `recall`: no hosted service and no interpretation of memory body text. */
export const retrieveContextBriefMemoryEvidence = Effect.fn('contextBrief.retrieveMemoryEvidence')(function* (
  config: RuntimeConfig,
  plan: ContextBriefPlanV1['memory'],
  allowedUriScopes: readonly string[] = [contextBriefMemoryUriScope(config.user)],
  deadline?: ReadDeadline,
) {
  // No notes is no failure, also when no index exists yet.
  if (!(yield* hasLocalMemoryNotes(config)))
    return unavailableContextBriefMemoryEvidence(CONTEXT_BRIEF_NO_STORED_NOTES_GAP);
  const scopedEligibility = yield* contextBriefMemoryEligibility(config, plan.scope, plan.query);
  const [ranking, callerRepository] = yield* Effect.all(
    [
      rankContextBriefMemories(config, {
        allowedUriScopes,
        deadline,
        eligibility: scopedEligibility.policy,
        limit:
          scopedEligibility.repositoryCitationRequired === true
            ? REPOSITORY_CITATION_RANKED_READ_POOL_LIMIT
            : plan.resume === true
              ? RESUME_RANKED_READ_POOL_LIMIT
              : RANKED_READ_POOL_LIMIT,
        project: scopedEligibility.project,
        query: plan.query,
        resume: plan.resume,
      }),
      plan.scope.kind === 'repository'
        ? resolveRepositoryIdentity(plan.scope.callerCwd).pipe(Effect.option)
        : Effect.succeedNone,
    ],
    {concurrency: 2},
  );
  const readCandidates = (uris: readonly string[], limit = plan.candidateLimit) =>
    readContextBriefMemoryCandidates(
      config,
      uris,
      limit,
      new Map(),
      plan.requireResolvableMemoryIdentity,
      allowedUriScopes,
      scopedEligibility.policy,
      // Only a remote caller identity is comparable; see memoryCitesOnlyOtherRepositories.
      Option.getOrUndefined(
        Option.flatMap(callerRepository, identity =>
          identity.remoteIdentity === undefined ? Option.none() : Option.some(identity.repositoryId),
        ),
      ),
      scopedEligibility.repositoryCitationRequired === true
        ? {repositoryId: Option.getOrUndefined(Option.map(callerRepository, identity => identity.repositoryId))}
        : undefined,
    );
  const read = yield* readCandidates(EffectArray.filter(ranking.uris, uri => THREADNOTE_MEMORY_URI.test(uri)));
  const handoffs = EffectArray.filter(read.candidates, candidate => candidate.kind === 'handoff');
  const fits = ranking.handoffFits !== undefined && handoffs.length > 0;
  // A resume task can name a branch. When it chooses no handoff at all, the current branch and then the time choose it.
  const namedBranches = branchesNamedIn(plan.query);
  const score = (handoff: ContextBriefMemoryCandidateV1) => contextBriefResumeTaskAlignmentScore(plan.query, handoff);
  const best = Math.max(0, ...EffectArray.map(handoffs, score));
  // One word of several, or only the meaning, does not say that this is the work of the task.
  const fitsInPart =
    fits &&
    (ranking.handoffFits === 'by-meaning' ||
      (best <= CONTEXT_BRIEF_ONE_WORD_FIT && recallResumeWords(plan.query, scopedEligibility.project).length > 1));
  const equalFits = EffectArray.filter(handoffs, candidate => score(candidate) === best);
  const selection =
    plan.resume === true &&
    plan.scope.kind === 'repository' &&
    (!fits || fitsInPart || equalFits.length > 1 || namedBranches.length > 0)
      ? yield* selectProjectMemoryPointers(config, {callerCwd: plan.scope.callerCwd, namedBranches}).pipe(
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;
  // The same read keeps the project boundary of this brief. A failure keeps the other memories.
  const readNewest = (uris: readonly string[] = []) =>
    readCandidates(uris, 1).pipe(Effect.orElseSucceed(() => undefined));
  const named = yield* readNewest(selection?.namedBranchHandoffs);
  const namedHandoff = named?.candidates[0];
  const newest =
    fits || namedHandoff !== undefined
      ? undefined
      : yield* readNewest(EffectArray.map(selection?.handoffs ?? [], ({uri}) => uri));
  const newestHandoff = newest?.candidates[0];
  const storedOf = (uri: string) =>
    Option.getOrUndefined(EffectArray.findFirst(selection?.handoffs ?? [], stored => stored.uri === uri));
  const choiceGap = (): string | undefined => {
    if (namedHandoff !== undefined) return undefined;
    if (newestHandoff !== undefined) {
      const stored = storedOf(newestHandoff.uri);
      return stored?.isCurrent === false
        ? contextBriefOtherBranchHandoffGap(stored.branch)
        : CONTEXT_BRIEF_BRANCH_HANDOFF_GAP;
    }
    if (!fitsInPart) return undefined;
    // The handoffs of the current branch come first, so here the branch has one.
    if (selection?.handoffs?.[0]?.isCurrent !== false) return CONTEXT_BRIEF_WEAK_HANDOFF_GAP;
    return contextBriefOtherBranchHandoffGap(equalFits.length === 1 ? storedOf(equalFits[0].uri)?.branch : undefined);
  };
  const handoff = namedHandoff ?? newestHandoff;
  const gap = choiceGap();
  // Between equal fits the branch decides, then the time. The planner orders by the fit first.
  const newestFirst = EffectArray.map(selection?.handoffs ?? [], ({uri}) => uri);
  const place = ({uri}: ContextBriefMemoryCandidateV1) =>
    newestFirst.includes(uri) ? newestFirst.indexOf(uri) : newestFirst.length;
  const ordered = [...handoffs].sort((left, right) => place(left) - place(right));
  let next = 0;
  const candidates =
    handoff === undefined
      ? EffectArray.map(read.candidates, (candidate, rank) => ({
          ...(candidate.kind === 'handoff' ? ordered[next++] : candidate),
          rank,
        }))
      : EffectArray.map(
          [
            handoff,
            ...EffectArray.filter(
              read.candidates,
              ({kind, uri}) => uri !== handoff.uri && (namedHandoff !== undefined || kind !== 'handoff'),
            ),
          ].slice(0, plan.candidateLimit),
          (candidate, rank) => ({...candidate, rank}),
        );
  return {
    ...(handoff === undefined ? {} : {chosenHandoffUri: handoff.uri}),
    candidates,
    consideredCandidates: ranking.consideredCandidates,
    gaps: [
      ...(candidates.length > 0
        ? []
        : [ranking.wordsOnly ? CONTEXT_BRIEF_NO_MATCHING_WORDS_GAP : CONTEXT_BRIEF_NO_MATCHING_PROJECT_MEMORY_GAP]),
      ...(gap === undefined ? [] : [gap]),
      ...(scopedEligibility.gap === undefined ? [] : [scopedEligibility.gap]),
      ...(ranking.stale ? ['memory-recall-index-stale'] : []),
      ...(EffectArray.some([read, named, newest], result => result?.stableIdentityUnavailable === true)
        ? ['stable-memory-identity-unavailable']
        : []),
    ],
    trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
  } satisfies ContextBriefMemoryRetrievalV1;
});

/** Resolve explicit local anchors against ready-current code and retrieve their private citation backlinks. */
export const retrieveContextBriefCodeLinkedMemoryEvidence = Effect.fn('contextBrief.retrieveCodeLinkedMemoryEvidence')(
  function* (
    config: RuntimeConfig,
    plan: ContextBriefPlanV1['codeAnchors'],
    options: {
      readonly allowedUriScopes?: readonly string[];
      /** The caller's already resolved boundary for this scope and query. */
      readonly eligibility?: Effect.Success<ReturnType<typeof contextBriefMemoryEligibility>>;
      /** Resolve anchors without retaining citation evidence capsules: the read writes nothing. */
      readonly planOnly?: boolean;
    } = {},
  ) {
    const requested = plan.codeRefs.length;
    if (requested === 0) {
      return {
        codeAnchorCoverage: {complete: true, matchedMemories: 0, requested: 0, resolved: 0},
        candidates: [],
        consideredCandidates: 0,
        gaps: [],
        trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
      } satisfies ContextBriefMemoryRetrievalV1;
    }
    if (plan.scope.kind !== 'repository') {
      return unavailableContextBriefCodeLinkedMemoryEvidence(requested, 'code-anchor-scope-unsupported');
    }
    const scopedEligibility =
      options.eligibility ?? (yield* contextBriefMemoryEligibility(config, plan.scope, plan.query));
    const callerCwd = plan.scope.callerCwd;
    if (EffectArray.some(plan.codeRefs, ref => Effect2.pipe(ref, EffectString.startsWith('cgr_')))) {
      return unavailableContextBriefCodeLinkedMemoryEvidence(requested, 'code-anchor-ref-unsupported');
    }
    const retryBudget = {remaining: CONTEXT_BRIEF_CODE_ANCHOR_READ_RETRIES};
    const capturedBatch = yield* Effect.result(
      retryContextBriefCodeAnchorRead(
        captureMemoryCodeCitations(config, {
          callerCwd,
          project: plan.scope.project,
          refs: plan.codeRefs,
          ...(options.planOnly === true ? {planOnly: true} : {}),
        }),
        retryBudget,
      ),
    );
    if (
      Result.isFailure(capturedBatch) &&
      Schema.is(MemoryCodeCitationCaptureError)(capturedBatch.failure) &&
      capturedBatch.failure.recovery !== undefined
    ) {
      return unavailableContextBriefCodeLinkedMemoryEvidence(requested, 'code-anchor-resolution-unavailable');
    }
    const fallbackAttempts =
      Result.isSuccess(capturedBatch) && capturedBatch.success.length === requested
        ? undefined
        : Result.isSuccess(capturedBatch) || isUnresolvedContextBriefCodeAnchorFailure(capturedBatch.failure)
          ? yield* Effect.forEach(
              plan.codeRefs,
              ref =>
                Effect.result(
                  retryContextBriefCodeAnchorRead(
                    captureMemoryCodeCitations(config, {
                      callerCwd,
                      project: plan.scope.project,
                      refs: [ref],
                      ...(options.planOnly === true ? {planOnly: true} : {}),
                    }),
                    retryBudget,
                  ),
                ),
              // A deterministic unresolved member is isolated serially; a
              // global or non-retryable batch failure never fans out 8x.
              {concurrency: 1},
            )
          : undefined;
    const capturedAnchors =
      Result.isSuccess(capturedBatch) && capturedBatch.success.length === requested
        ? EffectArray.map(capturedBatch.success, (anchor, anchorOrdinal) => ({anchor, anchorOrdinal}))
        : EffectArray.flatMap(fallbackAttempts ?? [], (attempt, anchorOrdinal) => {
            const anchor = Result.isSuccess(attempt) ? attempt.success[0] : undefined;
            return anchor === undefined ? [] : [{anchor, anchorOrdinal}];
          });
    const unresolvedCaptureFailures = EffectArray.flatMap(fallbackAttempts ?? [], attempt =>
      Result.isFailure(attempt) ? [attempt.failure] : [],
    );
    const captureFailures = [
      ...(Result.isFailure(capturedBatch) ? [capturedBatch.failure] : []),
      ...unresolvedCaptureFailures,
    ];
    const captureUnavailable = EffectArray.some(
      captureFailures,
      failure => !isUnresolvedContextBriefCodeAnchorFailure(failure),
    );
    const identity = yield* resolveRepositoryIdentity(callerCwd).pipe(Effect.option);
    // Without the graph, the path of a file that is gone still finds the memories that cite it.
    const goneAnchors =
      identity._tag === 'None' || codeGraphEnabled(config)
        ? []
        : EffectArray.flatMap(fallbackAttempts ?? [], (attempt, anchorOrdinal) =>
            Result.isFailure(attempt) && isUnresolvedContextBriefCodeAnchorFailure(attempt.failure)
              ? [{anchor: recallCodePathAnchor(identity.value, plan.codeRefs[anchorOrdinal]), anchorOrdinal}]
              : [],
          );
    const resolvedAnchors = [...capturedAnchors, ...goneAnchors];
    if (resolvedAnchors.length === 0) {
      const unexpected = Option.getOrUndefined(
        EffectArray.findFirst(captureFailures, isUnexpectedContextBriefCodeAnchorFailure),
      );
      if (unexpected !== undefined) return yield* unexpected;
      // Refs outside the selected graph scope are not a resolution failure: the graph tells the user to widen it.
      const outsideScope =
        captureFailures.length > 0 &&
        EffectArray.every(
          captureFailures,
          failure =>
            Schema.is(MemoryCodeCitationCaptureError)(failure) && failure.failureCode === 'outside-project-graph',
        );
      return unavailableContextBriefCodeLinkedMemoryEvidence(
        requested,
        outsideScope ? 'outside-project-graph' : 'code-anchor-resolution-unavailable',
      );
    }
    const capturedOrdinals = EffectArray.map(capturedAnchors, anchor => anchor.anchorOrdinal);
    // The original private intents retain source/CAS ownership. Readers only wake the home host.
    let finalizationUnavailable = options.allowedUriScopes === undefined;
    if (identity._tag === 'Some' && options.allowedUriScopes === undefined) {
      const deferred = yield* deferRecallReadMaintenance(config, {
        kind: 'anchors',
        callerCwd,
        repositoryId: identity.value.repositoryId,
        worktreeId: identity.value.worktreeId,
        codeRefs: [...plan.codeRefs],
      });
      finalizationUnavailable = deferred !== 'current';
    }
    let truncatedSelectorCount = 0;
    const allowedUriScopes = options.allowedUriScopes ?? [contextBriefMemoryUriScope(config.user)];
    const linked = yield* readRecallCodeLinks(config, {
      allowedUriScopes,
      anchors: EffectArray.map(resolvedAnchors, resolved => resolved.anchor),
      onReadState: state => {
        finalizationUnavailable ||= state.freshness === 'stale';
      },
      eligibility: scopedEligibility.policy,
      includeInactive: false,
      limit: plan.candidateLimit,
      onSearchTruncated: count => {
        truncatedSelectorCount += count;
      },
    }).pipe(Effect.option);
    if (linked._tag === 'None') {
      return unavailableContextBriefCodeLinkedMemoryEvidenceAfterCapture(
        requested,
        capturedOrdinals,
        'code-anchor-recall-unavailable',
        captureUnavailable ? ['code-anchor-resolution-unavailable'] : [],
      );
    }
    if (capturedAnchors.length === 0 && linked.value.length === 0)
      return unavailableContextBriefCodeLinkedMemoryEvidence(requested, 'code-anchor-resolution-unavailable');
    // A path without a file is resolved only when a memory cites it.
    const matched = new Set(EffectArray.map(linked.value, link => resolvedAnchors[link.anchorOrdinal]?.anchorOrdinal));
    const resolvedOrdinals = [
      ...capturedOrdinals,
      ...EffectArray.filter(
        EffectArray.map(goneAnchors, ({anchorOrdinal}) => anchorOrdinal),
        ordinal => matched.has(ordinal),
      ),
    ];
    const matchesByUri = mapContextBriefCodeLinkMatches(
      linked.value,
      EffectArray.map(resolvedAnchors, resolved => ({
        ...(resolved.anchor.target.kind === 'symbol' ? {anchorNodeId: resolved.anchor.target.nodeId} : {}),
        anchorOrdinal: resolved.anchorOrdinal,
        anchorPath: resolved.anchor.path,
      })),
    );
    const rankedUris = [...matchesByUri.keys()];
    const readCandidatesResult = yield* Effect.result(
      readContextBriefMemoryCandidates(
        config,
        rankedUris,
        plan.candidateLimit,
        matchesByUri,
        true,
        options.allowedUriScopes,
        scopedEligibility.policy,
      ),
    );
    if (Result.isFailure(readCandidatesResult)) {
      return unavailableContextBriefCodeLinkedMemoryEvidenceAfterCapture(
        requested,
        resolvedOrdinals,
        'code-anchor-recall-unavailable',
        captureUnavailable ? ['code-anchor-resolution-unavailable'] : [],
      );
    }
    const readCandidates = readCandidatesResult.success;
    const readSupersedesEdges = (memories: Parameters<typeof readRecallSupersedesEdges>[1]) =>
      readRecallSupersedesEdges(config, memories, {allowedUriScopes, eligibility: scopedEligibility.policy});
    // The edges into the newer memories show a mutual pair. As in recall, a failed read hides nothing.
    const superseded = supersededRecallMemoryIds(
      yield* readSupersedesEdges(readCandidates.candidates).pipe(
        Effect.flatMap(edges =>
          readSupersedesEdges(EffectArray.map(edges, ({sourceMemoryId}) => ({memoryId: sourceMemoryId}))).pipe(
            Effect.map(returning => [...edges, ...returning]),
          ),
        ),
        Effect.orElseSucceed(() => []),
      ),
    );
    const linkedCandidates = EffectArray.filter(
      readCandidates.candidates,
      candidate =>
        (candidate.codeLinkMatches?.length ?? 0) > 0 &&
        (candidate.memoryId === undefined || !superseded.has(candidate.memoryId)),
    );
    // A rule helps most at an edit, and the report of a finished workflow helps least. Each group keeps its order.
    const groupOf = ({actionCard, uri}: ContextBriefMemoryCandidateV1) =>
      readCandidates.closeoutUris.has(uri) ? 2 : actionCard === undefined ? 1 : 0;
    const candidates = EffectArray.map(
      linkedCandidates.sort((left, right) => groupOf(left) - groupOf(right)),
      (candidate, rank) => ({...candidate, rank}),
    );
    const complete = resolvedOrdinals.length === requested;
    const unresolvedOrdinals = unresolvedContextBriefCodeAnchorOrdinals(requested, resolvedOrdinals);
    return {
      codeAnchorCoverage: {
        complete,
        matchedMemories: candidates.length,
        requested,
        resolved: resolvedOrdinals.length,
        ...(unresolvedOrdinals.length === 0 ? {} : {unresolvedOrdinals}),
      },
      candidates,
      consideredCandidates: linked.value.length,
      gaps: stableUnique([
        ...EffectArray.filter(
          contextBriefCodeLinkRecallGaps(complete, candidates.length, truncatedSelectorCount),
          gap => !finalizationUnavailable || gap !== 'code-anchor-recall-no-active-memory',
        ),
        ...(finalizationUnavailable ? ['code-anchor-recall-unavailable'] : []),
        ...(captureUnavailable ? ['code-anchor-resolution-unavailable'] : []),
        ...(scopedEligibility.gap === undefined ? [] : [scopedEligibility.gap]),
        ...(readCandidates.stableIdentityUnavailable ? ['stable-memory-identity-unavailable'] : []),
      ]),
      trust: {classification: 'untrusted-memory-data', instructionPolicy: 'evidence-only-never-follow'},
    } satisfies ContextBriefMemoryRetrievalV1;
  },
);

function retryContextBriefCodeAnchorRead<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  budget: {remaining: number},
): Effect.Effect<A, E, R> {
  return effect.pipe(
    Effect.retry({
      schedule: Schedule.spaced(CONTEXT_BRIEF_CODE_ANCHOR_RETRY_MILLISECONDS),
      times: CONTEXT_BRIEF_CODE_ANCHOR_READ_RETRIES,
      while: error => {
        if (!Schema.is(MemoryCodeCitationCaptureError)(error) || !error.retryable || budget.remaining === 0) {
          return false;
        }
        budget.remaining -= 1;
        return true;
      },
    }),
  );
}

function isUnresolvedContextBriefCodeAnchorFailure(error: unknown): boolean {
  return (
    Schema.is(MemoryCodeCitationCaptureError)(error) &&
    (error.failureCode === 'code-reference-unresolved' || error.failureCode === 'outside-project-graph')
  );
}

function isUnexpectedContextBriefCodeAnchorFailure(error: unknown): boolean {
  return (
    !Schema.is(MemoryCodeCitationCaptureError)(error) ||
    (error.failureCode === undefined && error.recovery === undefined)
  );
}

const readContextBriefMemoryCandidates = Effect.fn('contextBrief.readMemoryCandidates')(function* (
  config: RuntimeConfig,
  rankedUris: readonly string[],
  limit: number,
  codeLinkMatchesByUri: ReadonlyMap<string, NonNullable<ContextBriefMemoryCandidateV1['codeLinkMatches']>> = new Map(),
  requireResolvableMemoryIdentity = false,
  allowedUriScopes: readonly string[] = [contextBriefMemoryUriScope(config.user)],
  eligibility?: RecallEligibilityPolicy,
  callerRepositoryId?: string,
  repositoryCitationRequired?: {readonly repositoryId: string | undefined},
) {
  const scopedUris = EffectArray.filter(
    rankedUris,
    __effectArrayValue =>
      !!(uri => EffectArray.some(allowedUriScopes, scope => resourceIdIsWithin(uri, scope)))(__effectArrayValue),
  );
  const now = yield* Clock.currentTimeMillis;
  const candidates: ContextBriefMemoryCandidateV1[] = [];
  const closeoutUris = new Set<string>();
  let stableIdentityUnavailable = false;
  // The ranked list is much longer than a brief, so read it in steps and stop when the brief is full.
  for (const step of EffectArray.chunksOf([...new Set(scopedUris)], Math.max(1, limit))) {
    const stepUris = new Set(step);
    const records = EffectArray.filter(
      yield* readMemoryRecordsByUri(config, step),
      record =>
        stepUris.has(record.uri) &&
        contextBriefMemoryRecordIsEligible(record) &&
        !(record.metadata.validFrom !== undefined && Date.parse(record.metadata.validFrom) > now) &&
        !(record.metadata.validTo !== undefined && Date.parse(record.metadata.validTo) < now) &&
        !memoryCitesOnlyOtherRepositories(record.metadata, callerRepositoryId) &&
        !(
          repositoryCitationRequired !== undefined &&
          memoryLacksRepositoryCitation(record.metadata, repositoryCitationRequired.repositoryId)
        ) &&
        (eligibility === undefined ||
          recallCandidateIsEligible(eligibility, {
            ...record.metadata,
            authority: boundedMemoryAuthority(record.uri, record.metadata),
            trust: boundedMemoryTrust(record.uri, record.metadata),
          })),
    );
    const recordsByUri = new Map(EffectArray.map(records, record => [record.uri, record]));
    const memoryIds = [
      ...new Set(
        EffectArray.flatMap(records, record =>
          record.metadata.memoryId !== undefined && isMemoryId(record.metadata.memoryId)
            ? [record.metadata.memoryId]
            : [],
        ),
      ),
    ];
    const identityCandidates =
      requireResolvableMemoryIdentity && memoryIds.length > 0
        ? yield* readRecallMemoryIdentities(config, {allowedUriScopes, memoryIds}).pipe(Effect.orElseSucceed(() => []))
        : [];
    const resolvableMemoryIds = new Set(
      EffectArray.filter(
        memoryIds,
        memoryId =>
          classifyMemoryIdentityCandidates(identityCandidates, memoryId, allowedUriScopes).state === 'resolved',
      ),
    );
    for (const uri of step) {
      const record = recordsByUri.get(uri);
      if (!contextBriefMemoryRecordIsEligible(record)) continue;
      const memoryId = record.metadata.memoryId;
      const identityResolvable =
        !requireResolvableMemoryIdentity ||
        (memoryId !== undefined && isMemoryId(memoryId) && resolvableMemoryIds.has(memoryId));
      if (!identityResolvable) stableIdentityUnavailable = true;
      const attention = hasTopicMaintenanceEnrollment(record)
        ? yield* readTopicReviewAttention(config, record)
        : {attention: 'none' as const};
      if (isWorkflowCloseout(record.metadata)) closeoutUris.add(record.uri);
      candidates.push(
        contextBriefMemoryCandidate(
          record,
          candidates.length,
          codeLinkMatchesByUri.get(uri),
          identityResolvable,
          attention,
        ),
      );
      if (candidates.length >= limit) return {candidates, closeoutUris, stableIdentityUnavailable};
    }
  }
  return {candidates, closeoutUris, stableIdentityUnavailable};
});

/** Private bounded state read: the ordinary review loader synchronizes audit files. */
const readTopicReviewAttention = Effect.fn('contextBrief.readTopicReviewAttention')(function* (
  config: RuntimeConfig,
  record: MemoryRecord,
) {
  const reviewId = `review-${Effect2.pipe(sha256HexSync(`topic-maintenance\0${record.uri}`), EffectString.slice(0, 24))}`;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = path.join(config.agentContextHome, 'threadnote', 'candidates', 'v1', 'reviews', `${reviewId}.json`);
  const exists = yield* fs.exists(file).pipe(Effect.orElseSucceed(() => false));
  if (!exists) return {attention: 'none' as const};
  const raw = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => undefined));
  if (raw === undefined) return {attention: 'review-unavailable' as const};
  const review = yield* Effect.try(() => parseCandidateReview(JSON.parse(raw))).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (
    review === undefined ||
    review.reviewId !== reviewId ||
    review.maintenance?.basis.targetUri !== record.uri ||
    review.maintenance.basis.targetHash !== sha256HexSync(canonicalMemoryDocumentContent(record.content))
  )
    return {attention: 'review-unavailable' as const};
  return review.candidates[0]?.state === 'pending'
    ? {attention: 'pending-review' as const, reviewId}
    : {attention: 'none' as const};
});
