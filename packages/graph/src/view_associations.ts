import {Array as EffectArray, Effect, Option} from 'effect';
import {readPersistedCodeGraphLocalAssociation} from './local_provenance.js';
import {CodeGraphStore} from './store.js';

/** Most active views read at once, so an old missing view stays visible behind newer ones. */
export const CODE_GRAPH_VIEW_ASSOCIATION_LIMIT = 1_024;

/** Read the active views of one database and their private folder associations. This never starts Git. */
export const readCodeGraphDatabaseViewAssociations = Effect.fn('codeGraph.readDatabaseViewAssociations')(function* (
  threadnoteHome: string,
  databasePath: string,
  checkoutId: string,
) {
  const store = yield* CodeGraphStore;
  const views = yield* store
    .loadActiveViewIdentities(databasePath, CODE_GRAPH_VIEW_ASSOCIATION_LIMIT)
    .pipe(Effect.orElseSucceed(() => []));
  const associations = yield* Effect.forEach(
    views,
    view =>
      readPersistedCodeGraphLocalAssociation(threadnoteHome, {
        checkoutId,
        repositoryId: view.repositoryId,
        worktreeId: view.worktreeId,
      }),
    {concurrency: 4},
  );
  const anchor = Option.getOrUndefined(
    EffectArray.findFirst(associations, association => association.state === 'verified' && 'path' in association),
  );
  const missing = EffectArray.filter(associations, association => association.state === 'missing').length;
  return {
    /** Every view is read and every folder is missing. Legacy, stale and invalid views count as not missing. */
    allMissing: views.length > 0 && views.length < CODE_GRAPH_VIEW_ASSOCIATION_LIMIT && missing === views.length,
    anchorPath: anchor !== undefined && 'path' in anchor ? anchor.path : undefined,
    missing,
    viewCount: views.length,
  };
});
