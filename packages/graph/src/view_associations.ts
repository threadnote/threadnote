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
    missingViews,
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
 * Whether a reconciliation unit could release a missing view: its path is missing and Git does not register it. It
 * reads one group of at most one page at a time and answers at the first group with a releasable target or an
 * unknown observation. This only filters; the tick proves each release.
 */
export const hasReleasableCodeGraphView = Effect.fn('codeGraph.hasReleasableView')(function* (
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
  for (const group of EffectArray.chunksOf(wanted, CODE_GRAPH_WORKTREE_RECONCILIATION_CANDIDATE_LIMIT)) {
    const evidence = yield* Effect.forEach(
      group,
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
    if (candidates.length === 0) continue;
    const observed = yield* observeCodeGraphWorktreeReconciliationAuthority(
      anchor,
      EffectArray.map(candidates, authorityTarget),
    );
    if (observed.state === 'unknown') return true;
    if (
      EffectArray.some(
        candidates,
        (_entry, index) => observed.pathStates[index] === 'missing' && observed.registryStates[index] === 'absent',
      )
    ) {
      return true;
    }
  }
  return false;
});
