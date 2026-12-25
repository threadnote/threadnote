import * as EffectString from 'effect/String';
import {Array as EffectArray, Console, Effect, FileSystem} from 'effect';
import {isFileLockTimeout} from '@threadnote/platform/file/lock';
import {withMemoryUriLocks} from '@threadnote/memory/lock';
import {memoryIdentityWriteLockKeys} from '../memory/relations.js';
import {expandPersonalMemoryReference} from '../memory/personal_reference.js';
import {observeSharedRepositoryHomeLock, withSharedRepositoryLock} from './share/lock.js';
import {
  installSharedAgentArtifacts as installSharedAgentArtifactsEffect,
  listSharedAgentArtifacts as listSharedAgentArtifactsEffect,
  listShareConflicts as listShareConflictsEffect,
  markSharedAutoSyncDeferred,
  personalUriFor,
  removeMemoryUri as removeMemoryUriEffect,
  refreshSharedReposInBackground as refreshSharedReposInBackgroundEffect,
  resolveShareConflict as resolveShareConflictEffect,
  resolveTeam as resolveTeamEffect,
  runShareConflictResolve as runShareConflictResolveEffect,
  runShareConflicts as runShareConflictsEffect,
  runShareConflictShow as runShareConflictShowEffect,
  runShareInit as runShareInitEffect,
  runShareInstallArtifacts as runShareInstallArtifactsEffect,
  runShareList as runShareListEffect,
  runSharePublish as runSharePublishEffect,
  runSharePublishArtifact as runSharePublishArtifactEffect,
  runSharePublishBundle as runSharePublishBundleEffect,
  runShareRemove as runShareRemoveEffect,
  runShareRename as runShareRenameEffect,
  runShareSetAccess as runShareSetAccessEffect,
  runShareSetUrl as runShareSetUrlEffect,
  runShareStatus as runShareStatusEffect,
  runShareSync as runShareSyncEffect,
  runShareUnpublish as runShareUnpublishEffect,
  shareAgentArtifact as shareAgentArtifactEffect,
  shareBundlePack as shareBundlePackEffect,
  showShareConflict as showShareConflictEffect,
  SHARED_BACKGROUND_FETCH_INTERVAL_MILLISECONDS,
  sharedUriFor,
  syncSharedReposBeforeAgentRead as syncSharedReposBeforeAgentReadEffect,
} from '../share/index.js';
import {NATIVE_RESOURCE_BACKEND, resourceExists, sharedTeamNameForUri, ShareOperationError} from '../share/core.js';
import {isSharePushFailure} from '../share/git.js';
import {assertNotPurged} from '../share/purge_tombstone.js';
import type {
  ShareConflictOptions,
  ShareConflictResolveOptions,
  ShareConflictShowOptions,
  ShareInitOptions,
  ShareInstallArtifactsOptions,
  ShareListArtifactsOptions,
  ShareListOptions,
  SharePublishArtifactOptions,
  SharePublishOptions,
  ShareRemoveOptions,
  ShareRenameOptions,
  ShareSetAccessOptions,
  ShareSetUrlOptions,
  ShareStatusOptions,
  ShareSyncOptions,
  ShareUnpublishOptions,
  ShareRuntime,
} from '../types.js';

const SHARED_REPOSITORY_READ_LOCK_WAIT_TIMEOUT_MILLISECONDS = 250;
const SHARED_REPOSITORY_READ_UNHEALTHY_LOCK_WARNING =
  'Shared repository auto-sync used the local snapshot because the repository lock was stale or unverifiable; run threadnote doctor --dry-run if this warning persists.';

export const runShareInit = (config: ShareRuntime, remoteUrl: string, options: ShareInitOptions) =>
  withSharedRepositoryLock(config, runShareInitEffect(config, remoteUrl, options));
export const runShareStatus = (config: ShareRuntime, options: ShareStatusOptions) =>
  withSharedRepositoryLock(config, runShareStatusEffect(config, options));
export const runShareSync = (config: ShareRuntime, options: ShareSyncOptions) =>
  withSharedRepositoryLock(config, runShareSyncEffect(config, options));
export const monitorSharedRepositories = Effect.fn('share.monitorRepositories')(function* (config: ShareRuntime) {
  const refresh = (force: boolean) =>
    withSharedRepositoryLock(config, refreshSharedReposInBackgroundEffect(config, force)).pipe(
      Effect.catch(error =>
        Console.error(`share auto-fetch failed: ${error instanceof Error ? error.message : String(error)}`),
      ),
    );
  yield* refresh(true);
  while (true) {
    yield* Effect.sleep(SHARED_BACKGROUND_FETCH_INTERVAL_MILLISECONDS);
    yield* refresh(false);
  }
});
export const syncSharedReposBeforeAgentRead = Effect.fn('share.syncBeforeAgentRead')(function* (
  config: ShareRuntime,
  teamSelector?: string | readonly string[],
) {
  const observed = yield* observeSharedRepositoryHomeLock(config.agentContextHome);
  if (observed === 'active') {
    markSharedAutoSyncDeferred(config);
    return {syncedTeams: [] as readonly string[], warnings: [] as readonly string[], deferred: true as const};
  }
  const sync = withSharedRepositoryLock(config, syncSharedReposBeforeAgentReadEffect(config, teamSelector), {
    waitTimeoutMilliseconds: SHARED_REPOSITORY_READ_LOCK_WAIT_TIMEOUT_MILLISECONDS,
  });
  return yield* sync.pipe(
    Effect.catchIf(isFileLockTimeout, () =>
      Effect.sync(() => markSharedAutoSyncDeferred(config)).pipe(
        Effect.andThen(observeSharedRepositoryHomeLock(config.agentContextHome)),
        Effect.map(lockState => ({
          syncedTeams: [] as readonly string[],
          deferred: true as const,
          warnings:
            lockState === 'unhealthy'
              ? ([SHARED_REPOSITORY_READ_UNHEALTHY_LOCK_WARNING] as readonly string[])
              : ([] as readonly string[]),
        })),
      ),
    ),
  );
});
export const runShareConflicts = (config: ShareRuntime, options: ShareConflictOptions) =>
  withSharedRepositoryLock(config, runShareConflictsEffect(config, options));
export const runShareConflictShow = (config: ShareRuntime, reference: string, options: ShareConflictShowOptions) =>
  withSharedRepositoryLock(config, runShareConflictShowEffect(config, reference, options));
export const listShareConflicts = (config: ShareRuntime, options: ShareConflictOptions) =>
  withSharedRepositoryLock(config, listShareConflictsEffect(config, options));
export const showShareConflict = (config: ShareRuntime, reference: string, options: ShareConflictShowOptions) =>
  withSharedRepositoryLock(config, showShareConflictEffect(config, reference, options));
export const runShareConflictResolve = (
  config: ShareRuntime,
  reference: string,
  options: ShareConflictResolveOptions,
) =>
  withShareConflictMutationLocks(config, reference, options, runShareConflictResolveEffect(config, reference, options));
/** Names the push that failed and the last step in a later failure. */
const afterFailedPush = (failure: Error, lastStep?: string) =>
  Effect.mapError((error: unknown) =>
    ShareOperationError.make({
      message: EffectArray.join(
        [
          ...new Set([failure.message, error instanceof Error ? error.message : String(error)]),
          ...(lastStep === undefined ? [] : [lastStep]),
        ],
        '\n',
      ),
    }),
  );
/**
 * After a shared write whose push failed, for example because the remote has newer commits: one sync follows the remote
 * and pushes the commit that waits. The caller holds the lock of the shared repositories, and no lock of a memory.
 */
const syncAfterFailedPush = Effect.fn('share.syncAfterFailedPush')(function* <E>(
  config: ShareRuntime,
  team: string,
  failure: E,
  lastStep?: string,
) {
  if (!isSharePushFailure(failure)) return yield* Effect.fail(failure);
  yield* runShareSyncEffect(config, {autoCommit: false, team}).pipe(afterFailedPush(failure, lastStep));
  return afterFailedPush(failure, lastStep);
});
/**
 * Runs a publish. When its push fails, for example because the remote has newer commits, one sync follows the remote and
 * pushes the commit, and a second run finishes the publish. The caller holds the lock of the shared repositories.
 */
export const publishFollowingRemote = <A, E, R>(
  config: ShareRuntime,
  options: {
    readonly publish: Effect.Effect<A, E, R>;
    readonly sourceUri: string;
    readonly targetUri: string;
    readonly team: string;
  },
) =>
  options.publish.pipe(
    Effect.catch(failure =>
      Effect.gen(function* () {
        const {publish, sourceUri, targetUri, team} = options;
        const nameLastStep = yield* syncAfterFailedPush(
          config,
          team,
          failure,
          `After a good sync, publish the memory again, so that your personal copy goes away: \`threadnote share publish ${sourceUri} --team ${team}\`.`,
        );
        // A second publish would bring back a memory that the team purged.
        if (!(yield* resourceExists(NATIVE_RESOURCE_BACKEND, config, targetUri)))
          return yield* ShareOperationError.make({
            message: `The team purged this text, or deleted ${targetUri}, so Threadnote did not publish it. Your personal copy ${sourceUri} stays.`,
          });
        return yield* publish.pipe(nameLastStep);
      }),
    ),
  );
/**
 * Runs a replace of a shared memory. When its push fails, one sync follows the remote, merges the edit and pushes it; the
 * result is then undefined. The caller holds the lock of the shared repositories.
 */
export const replaceFollowingRemote = <A, E, R>(
  config: ShareRuntime,
  options: {readonly memory: string; readonly replace: Effect.Effect<A, E, R>; readonly uri: string},
) =>
  options.replace.pipe(
    Effect.catch(failure =>
      Effect.gen(function* () {
        const {memory, uri} = options;
        const team = yield* resolveTeamEffect(config, sharedTeamNameForUri(config, uri));
        yield* syncAfterFailedPush(config, team.name, failure);
        // The sync drops a text that the team purged, and it can find that the team deleted the memory.
        yield* assertNotPurged(team.config.worktree, {content: memory, uri});
        if (!(yield* resourceExists(NATIVE_RESOURCE_BACKEND, config, uri)))
          return yield* ShareOperationError.make({
            message: `The team purged or deleted ${uri}, so Threadnote did not update it.`,
          });
        return undefined;
      }),
    ),
  );
export const runSharePublish = Effect.fn('share.publish')(function* (
  config: ShareRuntime,
  sourceReference: string,
  options: SharePublishOptions,
) {
  const sourceUri = expandPersonalMemoryReference(EffectString.trim(sourceReference), config.user);
  const publish = runSharePublishEffect(config, sourceUri, options);
  if (options.dryRun === true || options.preview === true) {
    return yield* publish;
  }
  return yield* withSharedRepositoryLock(
    config,
    Effect.gen(function* () {
      const team = yield* resolveTeamEffect(config, options.team);
      const targetUri = sharedUriFor(config, sourceUri, team.name);
      const fs = yield* FileSystem.FileSystem;
      const resolvedPublish = runSharePublishEffect(config, sourceUri, {...options, team: team.name});
      const lockedPublish = withMemoryUriLocks(fs, config.agentContextHome, [sourceUri, targetUri], resolvedPublish);
      return yield* publishFollowingRemote(config, {publish: lockedPublish, sourceUri, targetUri, team: team.name});
    }),
  );
});
export const runSharePublishArtifact = (
  config: ShareRuntime,
  sourcePath: string,
  options: SharePublishArtifactOptions,
) => withSharedRepositoryLock(config, runSharePublishArtifactEffect(config, sourcePath, options));
export const runSharePublishBundle = (
  config: ShareRuntime,
  manifestPath: string,
  options: SharePublishArtifactOptions,
) => withSharedRepositoryLock(config, runSharePublishBundleEffect(config, manifestPath, options));
export const shareAgentArtifact = (config: ShareRuntime, sourcePath: string, options: SharePublishArtifactOptions) =>
  withSharedRepositoryLock(config, shareAgentArtifactEffect(config, sourcePath, options));
export const shareBundlePack = (config: ShareRuntime, manifestPath: string, options: SharePublishArtifactOptions) =>
  withSharedRepositoryLock(config, shareBundlePackEffect(config, manifestPath, options));
export const runShareInstallArtifacts = (config: ShareRuntime, options: ShareInstallArtifactsOptions) =>
  withSharedRepositoryLock(config, runShareInstallArtifactsEffect(config, options));
export const runShareUnpublish = Effect.fn('share.unpublish')(function* (
  config: ShareRuntime,
  sourceUri: string,
  options: ShareUnpublishOptions,
) {
  const unpublish = runShareUnpublishEffect(config, sourceUri, options);
  if (options.dryRun === true) return yield* unpublish;
  return yield* withSharedRepositoryLock(
    config,
    Effect.gen(function* () {
      const team = yield* resolveTeamEffect(config, options.team);
      const targetUri = personalUriFor(config, sourceUri, team.name);
      const fs = yield* FileSystem.FileSystem;
      const resolvedUnpublish = runShareUnpublishEffect(config, sourceUri, {...options, team: team.name});
      const lockedUnpublish = withMemoryUriLocks(
        fs,
        config.agentContextHome,
        [sourceUri, targetUri],
        resolvedUnpublish,
      );
      return yield* lockedUnpublish.pipe(
        Effect.catch(failure =>
          Effect.gen(function* () {
            const nameLastStep = yield* syncAfterFailedPush(config, team.name, failure);
            // The second run finishes the unpublish: the shared memory is still in the store, or the sync removed it.
            if (yield* resourceExists(NATIVE_RESOURCE_BACKEND, config, sourceUri))
              return yield* lockedUnpublish.pipe(nameLastStep);
            yield* Console.log(`Unpublished ${sourceUri} -> ${targetUri}`);
          }),
        ),
      );
    }),
  );
});
export const runShareList = (config: ShareRuntime, options: ShareListOptions) => runShareListEffect(config, options);
export const runShareRename = (config: ShareRuntime, options: ShareRenameOptions) =>
  withSharedRepositoryLock(config, runShareRenameEffect(config, options));
export const runShareSetAccess = (config: ShareRuntime, options: ShareSetAccessOptions) =>
  withSharedRepositoryLock(config, runShareSetAccessEffect(config, options));
export const runShareSetUrl = (config: ShareRuntime, remoteUrl: string, options: ShareSetUrlOptions) =>
  withSharedRepositoryLock(config, runShareSetUrlEffect(config, remoteUrl, options));
export const runShareRemove = (config: ShareRuntime, options: ShareRemoveOptions) =>
  withSharedRepositoryLock(config, runShareRemoveEffect(config, options));
export const resolveShareConflict = (config: ShareRuntime, reference: string, options: ShareConflictResolveOptions) =>
  withShareConflictMutationLocks(config, reference, options, resolveShareConflictEffect(config, reference, options));
export const listSharedAgentArtifacts = (config: ShareRuntime, options: ShareListArtifactsOptions) =>
  withSharedRepositoryLock(config, listSharedAgentArtifactsEffect(config, options));
export const installSharedAgentArtifacts = (config: ShareRuntime, options: ShareInstallArtifactsOptions) =>
  withSharedRepositoryLock(config, installSharedAgentArtifactsEffect(config, options));
export const removeMemoryUri = removeMemoryUriEffect;

function withShareConflictMutationLocks<A, E, R>(
  config: ShareRuntime,
  reference: string,
  options: {readonly team?: string},
  mutation: Effect.Effect<A, E, R>,
) {
  return withSharedRepositoryLock(
    config,
    Effect.gen(function* () {
      const conflict = yield* showShareConflictEffect(config, reference, options);
      const fs = yield* FileSystem.FileSystem;
      return yield* withMemoryUriLocks(
        fs,
        config.agentContextHome,
        [conflict.uri, ...memoryIdentityWriteLockKeys(conflict.establishedMemoryId, [])],
        mutation,
      );
    }),
  );
}
