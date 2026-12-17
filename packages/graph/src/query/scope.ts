import {Array as EffectArray} from 'effect';
import {Effect, FileSystem, Path} from 'effect';
import {USER_MANIFEST_NAME} from '@threadnote/workspace/constants';
import type {ProjectManifest} from '@threadnote/workspace/config';
import {codeGraphSnapshotAdmissionCurrentForIdentity} from '../admission_freshness.js';
import {codeGraphSnapshotExtractorSetCurrent} from './snapshot_runtime.js';
import {observeCodeGraphStatusScope} from '../inventory/scope.js';
import {codeGraphIndexScopeMembershipDigest, type ResolvedCodeGraphIndexScope} from '../index_scope.js';
import type {CodeGraphLanguagePackRegistryShape} from '../languages/registry.js';
import type {CodeGraphLayout} from '../layout.js';
import type {CodeGraphAnalysisResult} from '../analysis.js';
import {resolveCodeGraphScopeRoute, type CodeGraphScopeRoute} from '../scope/routing.js';
import {
  assessCodeGraphScopeApplicability,
  codeGraphScopeAdmissionEvidence,
  codeGraphScopeAdmitsPath,
  type CodeGraphScopeApplicabilityEvidence,
} from '../scope/applicability.js';
import type {CodeGraphStoreShape} from '../store.js';
import type {
  CodeGraphProjectCoverage,
  CodeGraphQueryOptions,
  CodeGraphQueryResult,
  CodeGraphSnapshot,
  RepositoryIdentity,
} from '../types.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export interface CodeGraphQueryScope {
  readonly project: Pick<ProjectManifest, 'name' | 'graph' | 'uri'>;
  readonly scope?: ResolvedCodeGraphIndexScope;
  readonly evidence?: CodeGraphScopeApplicabilityEvidence;
}

/** Stored scope identities establish provenance only. They carry no current applicability observation. */
export interface CodeGraphReadyScopeReceipt {
  readonly scope: Pick<ResolvedCodeGraphIndexScope, 'closureDigest' | 'definitionDigest' | 'scopeKey'> & {
    readonly membershipDigest: string;
  };
  readonly evidence?: CodeGraphScopeApplicabilityEvidence;
}

/**
 * Compact proof that an already-selected ready snapshot belongs to the
 * parent-observed project graph. Large path and workspace lists stay in the
 * parent process; the isolated reader only needs these persisted identities.
 */
export interface CodeGraphQueryScopeReceipt extends CodeGraphReadyScopeReceipt {
  readonly evidence: CodeGraphScopeApplicabilityEvidence;
}

export function codeGraphQueryScopeReceipt(
  selection: CodeGraphQueryScope | undefined,
): CodeGraphQueryScopeReceipt | undefined {
  if (selection?.scope === undefined || selection.evidence === undefined) return undefined;
  return {
    scope: {
      closureDigest: selection.scope.closureDigest,
      definitionDigest: selection.scope.definitionDigest,
      membershipDigest: codeGraphIndexScopeMembershipDigest(selection.scope),
      scopeKey: selection.scope.scopeKey,
    },
    evidence: selection.evidence,
  };
}

/**
 * The warning that every result of a scoped project graph carries. It repeats `projectCoverage` as text for
 * surfaces that print warnings; consumers that read `projectCoverage` can drop it.
 */
export function codeGraphProjectScopeDisclosure(project: string): string {
  return `Results cover the selected project graph (${project}); absence does not establish repository-wide absence.`;
}

const OUTSIDE_SCOPE_WARNING_PREFIX = 'Code ref outside graph scope ';

/** Names code refs that the selected scope does not cover and how to widen the scope. */
export function codeGraphOutsideScopeWarning(
  paths: readonly string[],
  project: string,
  roots: readonly string[],
): string {
  return `${OUTSIDE_SCOPE_WARNING_PREFIX}${project}: ${Effect2.pipe(paths, EffectArray.join(', '))}; ${codeGraphProjectWidenHint(project, roots)}.`;
}

/** Quotes a word for a copied shell command when it holds characters outside a plain path. */
function shellWord(value: string): string {
  return /^[A-Za-z0-9._/@+-]+$/u.test(value)
    ? value
    : `'${Effect2.pipe(value, EffectString.replaceAll("'", "'\\''"))}'`;
}

/** True for codeGraphOutsideScopeWarning, also after a consumer shortens it. */
export function isCodeGraphOutsideScopeWarning(warning: string): boolean {
  return Effect2.pipe(warning, EffectString.startsWith(OUTSIDE_SCOPE_WARNING_PREFIX));
}

/**
 * The commands that add a folder to a graph scope. `graph scope set` replaces the roots, so the command repeats the
 * current roots.
 */
export function codeGraphProjectWidenHint(project: string, roots: readonly string[]): string {
  const current = Effect2.pipe(
    EffectArray.map(roots, root => `--root ${shellWord(root)}`),
    EffectArray.join(' '),
  );
  return `widen with \`threadnote graph scope set ${shellWord(project)} ${current === '' ? '' : `${current} `}--root <folder>\` and \`threadnote graph index --project ${shellWord(project)}\`, or select a full-repository project`;
}

/** True for the warning of codeGraphProjectScopeDisclosure, also after a consumer shortens it. */
export function isCodeGraphProjectScopeDisclosure(warning: string): boolean {
  return Effect2.pipe(warning, EffectString.startsWith('Results cover the selected project graph ('));
}

export function discloseCodeGraphAnalysisProjectCoverage(
  result: CodeGraphAnalysisResult,
  projectCoverage: CodeGraphProjectCoverage | undefined,
): CodeGraphAnalysisResult {
  if (projectCoverage === undefined) return result;
  return {
    ...result,
    projectCoverage,
    ...(projectCoverage.completeness === 'partial'
      ? {
          coverage: {...result.coverage, complete: false},
          warnings: [
            ...result.warnings,
            'The selected project graph has partial dependency coverage and cannot provide authoritative negative proof.',
          ],
        }
      : {}),
  };
}

export const observeCodeGraphQueryScope = Effect.fn('codeGraph.observeQueryScope')(function* (
  threadnoteHome: string,
  cwd: string,
  identity: RepositoryIdentity,
  languagePacks: CodeGraphLanguagePackRegistryShape,
  options: {
    readonly project?: string;
    /** The route that the caller already resolved for this directory and project. */
    readonly route?: CodeGraphScopeRoute;
    readonly manifestPath?: string;
    readonly onScopedRoute?: (project: CodeGraphQueryScope['project']) => Effect.Effect<void, unknown>;
    readonly preobservedWorktreeChanged?:
      boolean | Effect.Effect<boolean | undefined, unknown, FileSystem.FileSystem | Path.Path>;
  },
) {
  const path = yield* Path.Path;
  const route =
    options.route ??
    (yield* resolveCodeGraphScopeRoute(
      {
        agentContextHome: threadnoteHome,
        manifestPath: options.manifestPath ?? path.join(threadnoteHome, USER_MANIFEST_NAME),
      },
      cwd,
      options.project,
    ));
  if (route.state === 'full') return undefined;
  if (route.project.graph === undefined) return {project: route.project} satisfies CodeGraphQueryScope;
  yield* options.onScopedRoute?.(route.project) ?? Effect.void;
  const observed = yield* observeCodeGraphStatusScope(identity, route.project, {
    includeOpaqueCorpusAssets: false,
    languagePacks,
    preobservedWorktreeChanged: options.preobservedWorktreeChanged,
    threadnoteHome,
  });
  return {
    project: route.project,
    scope: observed.scope,
    evidence: observed.evidence,
  } satisfies CodeGraphQueryScope;
});

/**
 * The stale reason for a scope applicability mismatch. Changed source inside an unchanged scope is a commit or worktree
 * change, not a scope change.
 */
export function codeGraphScopeApplicabilityStaleReason(
  mismatch: string,
  sameCommit: boolean,
): 'commit-changed' | 'worktree-changed' | 'extractor-changed' | 'scope-changed' {
  switch (mismatch) {
    case 'overlayFingerprint':
      return 'worktree-changed';
    case 'inventoryFingerprint':
    case 'observedCommit':
      return sameCommit ? 'worktree-changed' : 'commit-changed';
    case 'extractorSet':
    case 'policyFingerprint':
      return 'extractor-changed';
    default:
      return 'scope-changed';
  }
}

/** Why a scoped snapshot is not current for this selection; undefined means it is current. */
export const codeGraphQueryScopeStaleReason = Effect.fn('codeGraph.queryScopeStaleReason')(function* (
  selection: CodeGraphQueryScope | CodeGraphReadyScopeReceipt,
  store: CodeGraphStoreShape,
  layout: CodeGraphLayout,
  snapshot: CodeGraphSnapshot,
  identity: RepositoryIdentity,
  languagePacks: CodeGraphLanguagePackRegistryShape,
) {
  if (selection.scope === undefined || selection.evidence === undefined) return 'scope-changed' as const;
  const active = yield* store.loadScopeApplicability(
    layout.databasePath,
    identity.worktreeId,
    selection.scope.scopeKey,
  );
  if (active === undefined || active.snapshotId !== snapshot.id) return 'scope-changed' as const;
  const applicability = assessCodeGraphScopeApplicability(active, selection.evidence);
  if (applicability.buildRequired)
    return codeGraphScopeApplicabilityStaleReason(
      applicability.reason,
      active.observedCommit === selection.evidence.observedCommit,
    );
  if (!(yield* codeGraphSnapshotExtractorSetCurrent(store, layout.databasePath, snapshot, languagePacks)))
    return 'extractor-changed' as const;
  // The persisted admission receipt proves the older snapshot. The new observation
  // independently proves equivalent inputs at the current commit without a write.
  const admitted = yield* codeGraphSnapshotAdmissionCurrentForIdentity(
    layout,
    snapshot,
    {...identity, headCommit: active.observedCommit},
    languagePacks,
    false,
    codeGraphScopeAdmissionEvidence(active),
  );
  return admitted ? undefined : ('admission-unverified' as const);
});

export const codeGraphQueryScopeCurrent = (...args: Parameters<typeof codeGraphQueryScopeStaleReason>) =>
  codeGraphQueryScopeStaleReason(...args).pipe(Effect.map(reason => reason === undefined));

export const codeGraphQueryScopeSnapshotCompatible = Effect.fn('codeGraph.queryScopeSnapshotCompatible')(function* (
  selection: CodeGraphQueryScope | CodeGraphReadyScopeReceipt | undefined,
  store: CodeGraphStoreShape,
  databasePath: string,
  worktreeId: string,
  snapshot: CodeGraphSnapshot,
  requireExactClosure = false,
) {
  if (selection?.scope === undefined) return snapshot.scopeId === undefined || snapshot.scopeId === 'full-repository';
  const active = yield* store.loadScopeApplicability(databasePath, worktreeId, selection.scope.scopeKey);
  const receipt = yield* store.loadSnapshotScopeReceipt(databasePath, snapshot.id, selection.scope.scopeKey);
  const membershipDigest =
    'membershipDigest' in selection.scope
      ? selection.scope.membershipDigest
      : codeGraphIndexScopeMembershipDigest(selection.scope);
  return (
    snapshot.scopeId === selection.scope.scopeKey &&
    active !== undefined &&
    receipt !== undefined &&
    active.repositoryId === snapshot.repositoryId &&
    active.snapshotId === snapshot.id &&
    receipt.snapshotId === snapshot.id &&
    active.definitionDigest === receipt.definitionDigest &&
    active.closureDigest === receipt.closureDigest &&
    active.definitionDigest === selection.scope.definitionDigest &&
    codeGraphIndexScopeMembershipDigest(receipt) === membershipDigest &&
    (!requireExactClosure || active.closureDigest === selection.scope.closureDigest)
  );
});

export const readCodeGraphReadyScopeReceipt = Effect.fn('codeGraph.readReadyScopeReceipt')(function* (
  store: CodeGraphStoreShape,
  databasePath: string,
  identity: RepositoryIdentity,
  snapshot: CodeGraphSnapshot,
  definition: {readonly scopeKey: string; readonly definitionDigest: string},
) {
  if (snapshot.repositoryId !== identity.repositoryId || snapshot.scopeId !== definition.scopeKey) return undefined;
  const receipt = yield* store.loadSnapshotScopeReceipt(databasePath, snapshot.id, definition.scopeKey);
  if (receipt === undefined || receipt.definitionDigest !== definition.definitionDigest) return undefined;
  const selection = {
    scope: {
      ...definition,
      closureDigest: receipt.closureDigest,
      membershipDigest: codeGraphIndexScopeMembershipDigest(receipt),
    },
  } satisfies CodeGraphReadyScopeReceipt;
  return (yield* codeGraphQueryScopeSnapshotCompatible(
    selection,
    store,
    databasePath,
    identity.worktreeId,
    snapshot,
    true,
  ))
    ? {selection, receipt}
    : undefined;
});

export function codeGraphProjectCoverage(
  selection: CodeGraphQueryScope | undefined,
  identity: RepositoryIdentity,
  snapshot: Pick<CodeGraphSnapshot, 'commit'> | undefined,
  current: boolean,
): CodeGraphProjectCoverage | undefined {
  if (selection === undefined) return undefined;
  const scope = selection.scope;
  return {
    project: selection.project.name,
    kind: scope === undefined ? 'full-repository' : 'project',
    configuredRoots: selection.project.graph?.roots ?? [],
    rootComponents: scope?.rootProjectIds.length ?? 0,
    dependencyComponents: scope === undefined ? 0 : scope.includedProjectIds.length - scope.rootProjectIds.length,
    completeness: scope?.completeness ?? 'complete',
    negativeProof: scope?.completeness === 'partial' ? 'unavailable' : 'selected-graph-only',
    ...(snapshot === undefined ? {} : {snapshotSourceCommit: snapshot.commit}),
    observedWorktreeCommit: identity.headCommit,
    reusedEquivalentSnapshot:
      scope !== undefined && current && snapshot !== undefined && snapshot.commit !== identity.headCommit,
  };
}

export function outsideCodeGraphProjectPaths(
  options: CodeGraphQueryOptions,
  scope: ResolvedCodeGraphIndexScope | undefined,
): readonly string[] {
  if (scope === undefined) return [];
  const selectors = options.operation === 'path' ? [options.from, options.to] : [options.query, options.symbol];
  return [
    ...new Set(
      EffectArray.flatMap(selectors, selector => {
        if (selector === undefined || /\s/u.test(selector)) return [];
        const candidate = Effect2.pipe(
          Effect2.pipe(selector, EffectString.split('#'))[0],
          EffectString.replaceAll('\\', '/'),
          EffectString.replace(/^\.\//u, ''),
        );
        if (
          (!Effect2.pipe(candidate, EffectString.includes('/')) && !/\.[A-Za-z0-9]+$/u.test(candidate)) ||
          Effect2.pipe(candidate, EffectString.startsWith('/')) ||
          EffectArray.some(Effect2.pipe(candidate, EffectString.split('/')), part => part === '..' || part === '.')
        )
          return [];
        return codeGraphScopeAdmitsPath(scope, candidate) ? [] : [candidate];
      }),
    ),
  ];
}

export function discloseCodeGraphProjectCoverage(
  result: CodeGraphQueryResult,
  coverage: CodeGraphProjectCoverage | undefined,
  outsidePaths: readonly string[] = [],
  outsideScopeChangedPaths?: number,
): CodeGraphQueryResult {
  if (coverage === undefined) return result;
  const partial = coverage.completeness === 'partial';
  return {
    ...result,
    projectCoverage: coverage,
    ...(outsideScopeChangedPaths === undefined ? {} : {outsideScopeChangedPaths}),
    ...(outsidePaths.length === 0
      ? {}
      : {
          outsideProjectGraph: {
            state: 'outside-project-graph' as const,
            paths: outsidePaths,
            suggestedActions: [
              `The paths are outside graph scope ${coverage.project}; ${codeGraphProjectWidenHint(coverage.project, coverage.configuredRoots)}.`,
              'Select a project whose graph includes the requested paths.',
            ],
          },
        }),
    ...(partial && result.searchCoverage?.status === 'exhaustive'
      ? {searchCoverage: {...result.searchCoverage, status: 'bounded' as const}}
      : {}),
    warnings: [
      ...result.warnings,
      ...(coverage.kind === 'project' ? [codeGraphProjectScopeDisclosure(coverage.project)] : []),
      ...(partial
        ? [
            'The selected project graph has partial dependency coverage and cannot provide authoritative negative proof.',
          ]
        : []),
      ...(outsidePaths.length > 0 ? ['Requested paths are outside the selected project graph.'] : []),
    ],
  };
}
