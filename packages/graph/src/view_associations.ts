import {Array as EffectArray, Effect, Option} from 'effect';
import {observeCodeGraphWorktreeReconciliationAuthority} from './git/worktree/registration.js';
import {
  readCodeGraphLocalFolderAssociation,
  readCodeGraphWorktreeReconciliationEvidenceCandidate,
  readPersistedCodeGraphLocalAssociation,
} from './local_provenance.js';
import {CodeGraphStore} from './store.js';
import {CODE_GRAPH_ACTIVE_VIEW_IDENTITY_LIMIT_MAXIMUM} from './store/active_views.js';
import type {RepositoryIdentity} from './types.js';
import {authorityTarget, CODE_GRAPH_WORKTREE_RECONCILIATION_CANDIDATE_LIMIT} from './worktree_reconciliation.js';

/** Read the active views of one database and the state of their folders. This never starts Git or writes a record. */
export const readCodeGraphDatabaseViewAssociations = Effect.fn('codeGraph.readDatabaseViewAssociations')(function* (
  threadnoteHome: string,
  databasePath: string,
  checkoutId: string,
) {
  const store = yield* CodeGraphStore;
  const views = yield* store
    .loadActiveViewIdentities(databasePath, CODE_GRAPH_ACTIVE_VIEW_IDENTITY_LIMIT_MAXIMUM)
    .pipe(Effect.orElseSucceed(() => []));
  const associations = yield* Effect.forEach(
    views,
    view =>
      readCodeGraphLocalFolderAssociation(threadnoteHome, {
        checkoutId,
        repositoryId: view.repositoryId,
        worktreeId: view.worktreeId,
      }),
    {concurrency: 4},
  );
  const missingViews = EffectArray.filter(views, (_view, index) => associations[index]?.state === 'missing');
  return {
    /** Every view is read and every folder is missing. Legacy, stale and invalid views count as not missing. */
    allMissing:
      views.length > 0 &&
      views.length < CODE_GRAPH_ACTIVE_VIEW_IDENTITY_LIMIT_MAXIMUM &&
      missingViews.length === views.length,
    missing: missingViews.length,
    missingViews,
    viewCount: views.length,
    views,
  };
});

/** Find the first view whose folder is verified with Git, one view after another. */
export const findVerifiedCodeGraphAnchorPath = Effect.fn('codeGraph.findVerifiedAnchorPath')(function* (
  threadnoteHome: string,
  checkoutId: string,
  views: readonly {readonly repositoryId: string; readonly worktreeId: string}[],
) {
  for (const view of views) {
    const association = yield* readPersistedCodeGraphLocalAssociation(threadnoteHome, {
      checkoutId,
      repositoryId: view.repositoryId,
      worktreeId: view.worktreeId,
    });
    if (association.state === 'verified' && association.path !== undefined) return association.path;
  }
  return undefined;
});

/**
 * Count the missing views that a reconciliation unit could release: path missing and not registered in Git. A
 * failed or unknown observation counts the whole group as possible. This only filters; the tick proves each release.
 */
export const countReleasableCodeGraphViews = Effect.fn('codeGraph.countReleasableViews')(function* (
  threadnoteHome: string,
  anchor: RepositoryIdentity,
  missingViews: readonly {readonly repositoryId: string; readonly worktreeId: string}[],
) {
  const seen = new Set<string>();
  const wanted = EffectArray.filter(missingViews, view => {
    if (view.repositoryId !== anchor.repositoryId || view.worktreeId === anchor.worktreeId) return false;
    if (seen.has(view.worktreeId)) return false;
    seen.add(view.worktreeId);
    return true;
  });
  const evidence = yield* Effect.forEach(
    wanted,
    view =>
      readCodeGraphWorktreeReconciliationEvidenceCandidate(threadnoteHome, {
        checkoutId: anchor.checkoutId,
        repositoryId: view.repositoryId,
        worktreeId: view.worktreeId,
      }).pipe(Effect.option),
    {concurrency: 1},
  );
  const candidates = EffectArray.flatMap(evidence, entry =>
    Option.isSome(entry) && entry.value.state === 'candidate' ? [entry.value] : [],
  );
  let releasable = 0;
  for (const group of EffectArray.chunksOf(candidates, CODE_GRAPH_WORKTREE_RECONCILIATION_CANDIDATE_LIMIT)) {
    const observed = yield* observeCodeGraphWorktreeReconciliationAuthority(
      anchor,
      EffectArray.map(group, authorityTarget),
    ).pipe(Effect.option);
    if (
      Option.isNone(observed) ||
      observed.value.state !== 'complete' ||
      observed.value.pathStates.length !== group.length ||
      observed.value.registryStates.length !== group.length
    ) {
      releasable += group.length;
      continue;
    }
    const complete = observed.value;
    releasable += EffectArray.filter(
      group,
      (_entry, index) => complete.pathStates[index] === 'missing' && complete.registryStates[index] === 'absent',
    ).length;
  }
  return releasable;
});
