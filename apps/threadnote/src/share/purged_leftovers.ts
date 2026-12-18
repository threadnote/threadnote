import {
  Array as EffectArray,
  Effect,
  FileSystem,
  Option,
  Path,
  Record as EffectRecord,
  String as EffectString,
} from 'effect';
import * as PlatformError from 'effect/PlatformError';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {expireRecallIndexValidation, loadRecallIndexData} from '@threadnote/recall/index';
import {parseResourceId} from '@threadnote/store/resource-id';
import {ResourceStore} from '@threadnote/store/resource-store';
import {uriSegment} from '@threadnote/workspace/manifest';
import {compactTeamMemoryIndexes} from '../team_memory_server/index_compaction.js';
import type {ShareRuntime} from '../types.js';
import {
  type ChangedFile,
  type ResolvedTeam,
  readTeamsFile,
  resourceStoreLocation,
  SHARED_SEGMENT,
  shownPath,
} from './core.js';
import {
  type SharePurgedVersion,
  sharePurgedVersion,
  sharePurgeFileDigest,
  sharePurgePathHash,
  type SharePurgeTombstone,
} from './purge_tombstone.js';
import {readGitFile, type ShareClone, writeGitFile} from './remote_positions.js';

/**
 * In the Git directory: for each cleanup step, a hash of the tombstones that it is done for. A step runs when its line
 * is not there, so a crash, a failure, a damaged file and an upgrade each only repeat it.
 */
const CLEANED_FILE = 'threadnote-share-cleaned-purges';
/**
 * In the Git directory: the new remote commit and the hashed paths of the changes after a rewrite of the history, until
 * the search indexes are cleaned. A rewrite can remove a text without a tombstone, or the tombstone file can be gone.
 */
const REWRITE_FILE = 'threadnote-share-index-cleanup';
const CONFLICT_BACKUP_FILES = ['local.md', 'shared.md', 'previous.md'];
/** The most names in one line of a report. */
const MAX_REPORTED_NAMES = 20;

/** A bounded list of names. */
export const named = (names: readonly string[]) =>
  `${EffectArray.join(EffectArray.map(EffectArray.take(names, MAX_REPORTED_NAMES), shownPath), ', ')}${names.length > MAX_REPORTED_NAMES ? ` and ${names.length - MAX_REPORTED_NAMES} more` : ''}`;

/** Records, before the branch moves, that the history was rewritten and the search indexes need a cleanup. */
export const recordRewrite = (clone: ShareClone, upstream: string) =>
  Effect.flatMap(readGitFile(clone, REWRITE_FILE), before =>
    writeGitFile(clone, REWRITE_FILE, [...new Set([...before, upstream])]),
  );

/** Adds the paths that a sync changes to the record of a rewrite, when there is one. */
export const recordRewrittenPaths = (clone: ShareClone, changes: readonly ChangedFile[]) =>
  Effect.flatMap(readGitFile(clone, REWRITE_FILE), before =>
    before.length === 0
      ? Effect.void
      : writeGitFile(clone, REWRITE_FILE, [
          ...new Set([...before, ...EffectArray.map(changes, change => sharePurgePathHash(change.relativePath))]),
        ]),
  );

type PurgedVersions = ReadonlyMap<string, readonly SharePurgedVersion[]>;

const isNotFound = (error: unknown) => error instanceof PlatformError.PlatformError && error.reason._tag === 'NotFound';

/**
 * Deletes each conflict backup file of a purged path that holds a purged version of it. `kept` names the directories of
 * such a path with another text, which can be work of the user. `unchecked` names what can hold a purged text, but could
 * not be read or deleted. Everything that is no backup is ignored.
 */
const removePurgedBackups = Effect.fn('share.removePurgedBackups')(function* (
  config: ShareRuntime,
  team: string,
  root: string,
  purged: PurgedVersions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const kept = new Set<string>();
  const unchecked = new Set<string>();
  const attempt = <A>(target: string, effect: Effect.Effect<A, unknown>) =>
    effect.pipe(
      Effect.asSome,
      Effect.catch(error =>
        Effect.sync(() => {
          if (!isNotFound(error)) unchecked.add(target);
          return Option.none<A>();
        }),
      ),
    );
  /** The entries of a directory; none of something else. */
  const entries = Effect.fnUntraced(function* (directory: string) {
    const info = yield* attempt(directory, fs.lstat(directory));
    if (Option.isNone(info) || info.value.type !== 'Directory') return [];
    return Option.getOrElse(yield* attempt(directory, fs.readDirectory(directory)), (): string[] => []);
  });
  const visit: (directory: string, segments: readonly string[]) => Effect.Effect<void> = Effect.fnUntraced(
    function* (directory, segments) {
      const names = yield* entries(directory);
      const relativePath = EffectArray.join(segments, '/');
      const versions = names.length === 0 ? undefined : purged.get(sharePurgePathHash(relativePath));
      for (const name of names) {
        const file = path.join(directory, name);
        if (versions === undefined || !CONFLICT_BACKUP_FILES.includes(name)) {
          yield* visit(file, [...segments, name]);
          continue;
        }
        const info = yield* attempt(file, fs.lstat(file));
        if (Option.isNone(info) || info.value.type !== 'File') continue;
        const content = yield* attempt(file, fs.readFile(file));
        if (Option.isNone(content)) continue;
        const digest = sharePurgeFileDigest(content.value);
        // The store normalizes a memory, so its copy can differ from the purged file in the metadata only.
        const {contentHash} = sharePurgedVersion(`${root}${relativePath}`, content.value);
        if (
          EffectArray.some(
            versions,
            version =>
              version.fileDigest === digest || (contentHash !== undefined && version.contentHash === contentHash),
          )
        )
          yield* attempt(file, fs.remove(file));
        else kept.add(directory);
      }
    },
  );
  // A team that was renamed has its older backups under its earlier name. Those of the other teams are not ours.
  const others = new Set(EffectRecord.keys((yield* readTeamsFile(config)).teams));
  const backups = path.join(config.agentContextHome, 'share', 'conflict-backups');
  for (const time of yield* entries(backups))
    for (const name of yield* entries(path.join(backups, time)))
      if (name === team || !others.has(name)) yield* visit(path.join(backups, time, name), []);
  return {kept: [...kept], unchecked: [...unchecked]};
});

/**
 * Removes the purged text from the pages of the search indexes. The purged version need not be the last one that this
 * clone had: an older version leaves its text in the free pages, so each new purge compacts the indexes. SQLite zeroes
 * deleted text only in some builds, so a deletion alone is not enough.
 */
const compactIndexes = Effect.fn('share.compactIndexesAfterPurge')(function* (
  config: ShareRuntime,
  root: string,
  purged: {readonly has: (pathHash: string) => boolean},
  afterRewrite: boolean,
) {
  const services = yield* Effect.context<Effect.Services<ReturnType<typeof loadRecallIndexData>>>();
  const store = yield* ResourceStore;
  const rootSegments = parseResourceId(root).segments.length;
  const hasPurge = (uri: string) =>
    EffectString.startsWith(root)(uri) &&
    purged.has(sharePurgePathHash(EffectArray.join(parseResourceId(uri).segments.slice(rootSegments), '/')));
  // A new memory at the purged path is in the store, and its index rows stay.
  const stored = new Set(
    EffectArray.filter(
      EffectArray.map(
        yield* store
          .list(resourceStoreLocation(config), root, {recursive: true})
          .pipe(Effect.catchTag('ResourceNotFound', () => Effect.succeed([]))),
        ({uri}) => uri,
      ),
      hasPurge,
    ),
  );
  const refresh = (uris: readonly string[]) =>
    Effect.forEach([false, true], includeInactive =>
      Effect.andThen(
        uris.length === 0 ? Effect.void : expireRecallIndexValidation(config.agentContextHome, includeInactive, uris),
        loadRecallIndexData(config, {allowedUriScopes: [], includeInactive, memoryIds: [], validateNow: true}),
      ),
    ).pipe(Effect.provideContext(services));
  // Its rows can still have the text of the version before, and an index that waits for its next use can have it of any
  // memory whose old versions a rewrite removed.
  if (stored.size > 0 || afterRewrite) yield* refresh([...stored]);
  yield* compactTeamMemoryIndexes(
    config.agentContextHome,
    uri => hasPurge(uri) && !stored.has(uri),
    refresh,
    new Set(),
    hasPurge,
    afterRewrite,
  );
});

/**
 * Removes the text of purged memories from the files of Threadnote outside Git: the pages of the search indexes, and the
 * conflict backups. Runs once for each new state of the tombstones, whatever this clone had of the memory, and for each
 * rewrite of the history, and again until it worked. `failed` names the changes that the store did not take: it can
 * still hold a purged text, so the indexes are done only when no such change is left. Returns the lines to report.
 */
export const removePurgedLeftovers = Effect.fn('share.removePurgedLeftovers')(function* (
  config: ShareRuntime,
  team: ResolvedTeam,
  clone: ShareClone,
  tombstones: readonly SharePurgeTombstone[],
  failed: readonly ChangedFile[],
) {
  const rewrite = yield* readGitFile(clone, REWRITE_FILE).pipe(Effect.orElseSucceed(() => ['unreadable']));
  if (tombstones.length === 0 && rewrite.length === 0) return [];
  const root = `threadnote://user/${uriSegment(config.user)}/memories/${SHARED_SEGMENT}/${team.name}/`;
  const purged: PurgedVersions = new Map(EffectArray.map(tombstones, entry => [entry.pathHash, entry.versions]));
  const hashOf = (value: unknown) => sha256HexSync(JSON.stringify(value));
  const purges = hashOf(
    EffectArray.map(tombstones, ({pathHash, purgedAt, versions}) => [
      pathHash,
      purgedAt,
      EffectArray.map(versions, version => version.fileDigest),
    ]),
  );
  const cleaned = new Set([...purged.keys(), ...rewrite]);
  const waiting = EffectArray.filter(
    EffectArray.map(failed, change => change.relativePath),
    relativePath => cleaned.has(sharePurgePathHash(relativePath)),
  );
  const indexLine = (rewritten: readonly string[]) =>
    `index ${hashOf(rewritten.length === 0 ? [purges, waiting] : [purges, waiting, rewritten])}`;
  const index = indexLine(rewrite);
  const backups = `backups ${hashOf([purges, team.name])}`;
  const before = yield* readGitFile(clone, CLEANED_FILE).pipe(Effect.orElseSucceed(() => [] as readonly string[]));
  const done = new Set(EffectArray.filter(before, line => line === index || line === backups));
  const report: string[] = [];
  const retry = `the next \`threadnote share sync\` tries again`;
  const step = <E, R>(line: string, what: string, effect: Effect.Effect<boolean, E, R>) =>
    done.has(line)
      ? Effect.void
      : effect.pipe(
          Effect.map(worked => {
            if (worked) done.add(line);
          }),
          Effect.catch(error =>
            Effect.sync(() => {
              report.push(
                `Could not remove the text of a removed memory of shared team "${team.name}" from the ${what}; ${retry}. ${error instanceof Error ? error.message : String(error)}`,
              );
            }),
          ),
        );
  yield* step(index, 'search indexes', Effect.as(compactIndexes(config, root, cleaned, rewrite.length > 0), true));
  // A change that the store did not take still needs the record.
  const ended = rewrite.length > 0 && waiting.length === 0 && done.has(index);
  if (ended) done.add(indexLine([]));
  if (tombstones.length > 0)
    yield* step(
      backups,
      'conflict backups',
      Effect.map(removePurgedBackups(config, team.name, root, purged), ({kept, unchecked}) => {
        if (kept.length > 0)
          report.push(
            `Conflict backups of a purged memory of shared team "${team.name}" hold another text, so they stay: ${named(kept)}. Delete them when you do not need them.`,
          );
        if (unchecked.length > 0)
          report.push(
            `Could not check or delete these conflict backups, which can hold the text of a purged memory of shared team "${team.name}": ${named(unchecked)}; ${retry}.`,
          );
        return unchecked.length === 0;
      }),
    );
  if (ended || done.size !== before.length)
    yield* writeGitFile(clone, CLEANED_FILE, [...done]).pipe(
      Effect.andThen(ended ? writeGitFile(clone, REWRITE_FILE, []) : Effect.void),
      Effect.catch(error =>
        Effect.sync(() => {
          report.push(
            `Could not record the cleanup of shared team "${team.name}"; ${retry}. ${error instanceof Error ? error.message : String(error)}`,
          );
        }),
      ),
    );
  return report;
});
