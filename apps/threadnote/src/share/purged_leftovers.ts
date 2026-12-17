import {Array as EffectArray, Effect, FileSystem, Path, Schema, String as EffectString} from 'effect';
import {expireRecallIndexValidation, loadRecallIndexData} from '@threadnote/recall/index';
import {compactTeamMemoryIndexes} from '../team_memory_server/index_compaction.js';
import type {ShareRuntime} from '../types.js';
import {
  type ChangedFile,
  NATIVE_RESOURCE_BACKEND,
  type ResolvedTeam,
  resourceExistsStrict,
  workfileToResourceUri,
} from './core.js';
import {
  sharePurgedVersion,
  sharePurgeFileDigest,
  sharePurgePathHash,
  type SharePurgeTombstone,
} from './purge_tombstone.js';
import {gitPath} from './remote_positions.js';

/** In the Git directory: the paths of the purged memories that a sync removes, until no text of them is left. */
const PURGED_PATHS_FILE = 'threadnote-share-purged-paths';
const PathList = Schema.fromJsonString(Schema.Array(Schema.String));
const CONFLICT_BACKUP_FILES = ['local.md', 'shared.md', 'previous.md'];

const readPurgedPaths = Effect.fn('share.readPurgedPaths')(function* (worktree: string) {
  const fs = yield* FileSystem.FileSystem;
  const file = yield* gitPath(worktree, PURGED_PATHS_FILE);
  const paths = (yield* fs.exists(file)) ? yield* Schema.decodeEffect(PathList)(yield* fs.readFileString(file)) : [];
  return {file, paths};
});

/** Records the purged paths before the store loses them, so a crash or a failure does not end the cleanup. */
export const recordPurgedPaths = Effect.fn('share.recordPurgedPaths')(function* (
  worktree: string,
  added: readonly string[],
) {
  if (added.length === 0) return;
  const fs = yield* FileSystem.FileSystem;
  const {file, paths} = yield* readPurgedPaths(worktree);
  yield* fs.writeFileString(file, JSON.stringify([...new Set([...paths, ...added])]));
});

/**
 * Deletes each conflict backup file of a purged path that holds a purged version of it. Returns the directories of that
 * path with another text, which can be work of the user.
 */
const removePurgedBackups = Effect.fn('share.removePurgedBackups')(function* (
  config: ShareRuntime,
  team: string,
  purged: readonly {readonly relativePath: string; readonly uri: string}[],
  tombstones: readonly SharePurgeTombstone[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(config.agentContextHome, 'share', 'conflict-backups');
  if (!(yield* fs.exists(root))) return [];
  const byPath = new Map(EffectArray.map(tombstones, entry => [entry.pathHash, entry.versions]));
  const kept = new Set<string>();
  for (const time of yield* fs.readDirectory(root))
    for (const {relativePath, uri} of purged) {
      const directory = path.join(root, time, team, ...EffectString.split('/')(relativePath));
      const versions = byPath.get(sharePurgePathHash(relativePath)) ?? [];
      for (const name of CONFLICT_BACKUP_FILES) {
        const file = path.join(directory, name);
        if (!(yield* fs.exists(file))) continue;
        const content = yield* fs.readFile(file);
        const digest = sharePurgeFileDigest(content);
        // The store normalizes a memory, so its copy can differ from the purged file in the metadata only.
        const {contentHash} = sharePurgedVersion(uri, content);
        if (
          EffectArray.some(
            versions,
            version =>
              version.fileDigest === digest || (contentHash !== undefined && version.contentHash === contentHash),
          )
        )
          yield* fs.remove(file);
        else kept.add(directory);
      }
    }
  return [...kept];
});

/**
 * Removes the text of the memories that this clone lost to a purge from the files of Threadnote outside Git: the pages
 * of the search indexes, and the conflict backups. Returns the lines to report. Does nothing unless a sync recorded a
 * purged path, and the record stays until this worked. `failed` names the changes that the store did not take, so it can
 * still hold the text.
 */
export const removePurgedLeftovers = Effect.fn('share.removePurgedLeftovers')(function* (
  config: ShareRuntime,
  team: ResolvedTeam,
  tombstones: readonly SharePurgeTombstone[],
  failed: readonly ChangedFile[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const services = yield* Effect.context<Effect.Services<ReturnType<typeof loadRecallIndexData>>>();
  const {worktree} = team.config;
  const remove = Effect.gen(function* () {
    const {file, paths} = yield* readPurgedPaths(worktree);
    if (paths.length === 0) return [];
    const purged = yield* Effect.forEach(paths, relativePath =>
      Effect.map(
        workfileToResourceUri(config, team.config, path.join(worktree, ...EffectString.split('/')(relativePath))),
        uri => ({relativePath, uri}),
      ),
    );
    const kept = yield* removePurgedBackups(config, team.name, purged, tombstones);
    // A new memory at the purged path is in the store, and its index rows stay.
    const gone = new Set(
      EffectArray.map(
        yield* Effect.filter(purged, ({uri}) =>
          Effect.map(resourceExistsStrict(NATIVE_RESOURCE_BACKEND, config, uri), exists => !exists),
        ),
        ({uri}) => uri,
      ),
    );
    yield* compactTeamMemoryIndexes(
      config.agentContextHome,
      uri => gone.has(uri),
      uris =>
        Effect.andThen(
          expireRecallIndexValidation(config.agentContextHome, true, uris),
          loadRecallIndexData(config, {
            allowedUriScopes: [],
            includeInactive: true,
            memoryIds: [],
            validateNow: true,
          }),
        ).pipe(Effect.provideContext(services)),
    );
    const left = EffectArray.filter(paths, relativePath =>
      EffectArray.some(failed, change => change.relativePath === relativePath),
    );
    yield* left.length === 0 ? fs.remove(file) : fs.writeFileString(file, JSON.stringify(left));
    return kept.length === 0
      ? []
      : [
          `Conflict backups of a purged memory of shared team "${team.name}" hold another text, so they stay: ${EffectArray.join(kept, ', ')}. Delete them when you do not need them.`,
        ];
  });
  return yield* remove.pipe(
    Effect.catch(error =>
      Effect.succeed([
        `Could not remove the text of a purged memory of shared team "${team.name}" from the search indexes and the conflict backups; the next \`threadnote share sync\` tries again. ${error instanceof Error ? error.message : String(error)}`,
      ]),
    ),
  );
});
