import {Array as EffectArray, Console, Effect, FileSystem, Option, Path, PlatformError, Schema} from 'effect';
import * as EffectString from 'effect/String';
import {isWorkflowRunRecordFile, readWorkflowRecordIdentities} from '@threadnote/memory/workflow-record';
import {threadnoteStorageLayout} from '@threadnote/store/layout';
import {resourceAccountMutationLockPolicy} from '@threadnote/store/resource/lock';
import {
  advanceCanonicalMutationGeneration,
  withCanonicalMutationLock,
} from '@threadnote/store/resource/mutation_generation';
import {uriSegment} from '@threadnote/store/resource-segment';
import {errorMessage} from '@threadnote/platform/errors';
import {refreshRecallDerivedIndexesAfterCanonicalMutation} from '@threadnote/recall/mcp/refresh';
import type {RuntimeConfig} from '@threadnote/workspace/config';

/** Release the account lock between batches, so a large home does not block other writers for long. */
const BATCH_SIZE = 200;

type Config = Pick<RuntimeConfig, 'account' | 'agentContextHome' | 'user'>;

export interface WorkflowRecordMigrationResult {
  /** Moved files, or files to move in a dry run, by folder below the storage root. */
  readonly byFolder: ReadonlyMap<string, number>;
  /** Files that stay because the other place already holds the same address. */
  readonly conflicts: number;
  readonly moved: number;
}

const roots = Effect.fn('workflowRecords.roots')(function* (config: Config, undo: boolean) {
  const path = yield* Path.Path;
  const layout = threadnoteStorageLayout(path, config.agentContextHome, config.account, uriSegment(config.user));
  return undo
    ? {from: layout.userWorkflowRecordsRoot, to: layout.userMemoriesRoot}
    : {from: layout.userMemoriesRoot, to: layout.userWorkflowRecordsRoot};
});

/** List the relative paths of personal memory files, without team folders and without links. */
const personalFiles = Effect.fn('workflowRecords.personalFiles')(function* (root: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(root))) return [];
  const realRoot = yield* fs.realPath(root);
  const files: string[] = [];
  const visit = (directory: string): Effect.Effect<void, PlatformError.PlatformError> =>
    Effect.gen(function* () {
      for (const name of [...(yield* fs.readDirectory(path.join(realRoot, directory)))].sort()) {
        const relative = path.join(directory, name);
        if (relative === 'shared') continue;
        const absolute = path.join(realRoot, relative);
        if (Option.isSome(yield* fs.readLink(absolute).pipe(Effect.option))) continue;
        const info = yield* fs.stat(absolute).pipe(Effect.option);
        if (Option.isNone(info)) continue;
        if (info.value.type === 'Directory') yield* visit(relative);
        else if (
          info.value.type === 'File' &&
          EffectString.endsWith('.md')(name) &&
          !EffectString.startsWith('.')(name)
        )
          files.push(relative);
      }
    });
  yield* visit('');
  return files;
});

const isRecordFile = (file: string) => isWorkflowRunRecordFile(file).pipe(Effect.orElseSucceed(() => false));

/**
 * Move workflow records between `memories` and `workflow-records`. A rename moves each file, and the place of a file is
 * the only state: a stopped migration continues with the files that remain, and a complete one finds none. It never
 * overwrites and never deletes.
 */
export const migrateWorkflowRecords = Effect.fn('workflowRecords.migrate')(function* (
  config: Config,
  options: {readonly apply: boolean; readonly undo?: boolean},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const undo = options.undo === true;
  const {from, to} = yield* roots(config, undo);
  const files = yield* personalFiles(from);
  const selected = undo
    ? files
    : yield* Effect.filter(files, file => isRecordFile(path.join(from, file)), {concurrency: 32});
  const byFolder = new Map<string, number>();
  let conflicts = 0;
  let moved = 0;
  const count = (file: string) => {
    const folder = path.dirname(file);
    byFolder.set(folder, (byFolder.get(folder) ?? 0) + 1);
    moved += 1;
  };
  const isFree = (file: string) => fs.exists(path.join(to, file)).pipe(Effect.map(exists => !exists));
  const moveBatch = (batch: readonly string[]) =>
    Effect.gen(function* () {
      // Another process can change a file after the listing, so each check runs again under the lock.
      const ready: string[] = [];
      for (const file of batch) {
        const source = path.join(from, file);
        if (!(yield* fs.exists(source)) || !(undo || (yield* isRecordFile(source)))) continue;
        if (yield* isFree(file)) ready.push(file);
        else conflicts += 1;
      }
      if (ready.length === 0) return;
      // The index checks this mark on its next read and then drops, or adds, the moved files.
      yield* advanceCanonicalMutationGeneration(fs, path, config.agentContextHome, config.account);
      for (const file of ready) {
        const destination = path.join(to, file);
        yield* fs.makeDirectory(path.dirname(destination), {recursive: true, mode: 0o700});
        yield* fs.rename(path.join(from, file), destination);
        count(file);
      }
    });
  if (options.apply) {
    for (const batch of EffectArray.chunksOf(selected, BATCH_SIZE))
      yield* withCanonicalMutationLock(
        fs,
        path,
        config.agentContextHome,
        config.account,
        resourceAccountMutationLockPolicy,
        moveBatch(batch),
      );
    // Fill the cache now, so that the first read by memory identity is not slow.
    if (!undo) yield* readWorkflowRecordIdentities(to);
  } else {
    for (const file of selected) {
      if (yield* isFree(file)) count(file);
      else conflicts += 1;
    }
  }
  return {byFolder, conflicts, moved} satisfies WorkflowRecordMigrationResult;
});

/** True while a migration can still move a file. A conflict needs a person, so it does not count. */
export const hasUnmigratedWorkflowRecords = (config: Config) =>
  migrateWorkflowRecords(config, {apply: false}).pipe(Effect.map(result => result.moved > 0));

export class WorkflowRecordReturnError extends Schema.TaggedError<
  WorkflowRecordReturnError,
  {readonly brand: unique symbol}
>()('WorkflowRecordReturnError', {message: Schema.String}) {}

/**
 * Move the records back before a version that reads them only from `memories` becomes active. It moves nothing when one
 * record is in both folders, because that version would then read a different copy.
 */
export const returnWorkflowRecords = Effect.fn('workflowRecords.return')(function* (
  config: Config,
  options: {readonly dryRun: boolean; readonly version: string},
) {
  const migrate = (apply: boolean) =>
    migrateWorkflowRecords(config, {apply, undo: true}).pipe(
      Effect.mapError(cause =>
        WorkflowRecordReturnError.make({
          message:
            `The workflow records could not move back into memories, so Threadnote ${options.version} was not activated: ` +
            `${errorMessage(cause)}. Run threadnote migrate-workflow-records --undo --apply, then run the update again.`,
        }),
      ),
    );
  const requireNoConflicts = Effect.fn('workflowRecords.requireNoConflicts')(function* (conflicts: number) {
    if (conflicts === 0) return;
    const {from, to} = yield* roots(config, true);
    return yield* WorkflowRecordReturnError.make({
      message:
        `${conflicts} workflow record(s) are in both ${from} and ${to}, so Threadnote ${options.version} was not ` +
        'activated. Move the copies that you do not need out of one folder, then run the update again.',
    });
  });
  const preview = yield* migrate(false);
  yield* requireNoConflicts(preview.conflicts);
  if (preview.moved === 0) return;
  const result = options.dryRun ? preview : yield* migrate(true);
  yield* requireNoConflicts(result.conflicts);
  yield* Console.log(
    `${options.dryRun ? 'Would move' : 'Moved'} ${result.moved} workflow record(s) back into memories, because ` +
      `Threadnote ${options.version} reads them only there.`,
  );
});

export const runMigrateWorkflowRecords = Effect.fn('runMigrateWorkflowRecords')(function* (
  config: Config & Pick<RuntimeConfig, 'manifestPath'>,
  options: {readonly apply?: boolean; readonly undo?: boolean},
) {
  const apply = options.apply === true;
  const undo = options.undo === true;
  const result = yield* migrateWorkflowRecords(config, {apply, undo});
  for (const [folder, count] of [...result.byFolder].sort(([left], [right]) => (left < right ? -1 : 1)))
    yield* Console.log(`${apply ? 'Moved' : 'Would move'} ${count} from ${folder}`);
  const destination = undo ? 'memories' : 'workflow-records';
  yield* Console.log(
    `${apply ? 'Moved' : 'Would move'} ${result.moved} workflow record(s) into ${destination}. Their threadnote:// addresses do not change.`,
  );
  if (apply && !undo && result.moved > 0)
    yield* Console.log('Move them back with: threadnote migrate-workflow-records --undo --apply');
  if (result.conflicts > 0)
    yield* Console.log(`${result.conflicts} file(s) stay: the other folder already has the same address.`);
  // The move marked the index as old. The renewal compares all files, so it needs no list of the moved ones.
  if (apply && result.moved > 0) yield* refreshRecallDerivedIndexesAfterCanonicalMutation(config, []);
  if (!apply && result.moved > 0)
    yield* Console.log(`Run threadnote migrate-workflow-records ${undo ? '--undo ' : ''}--apply to move them.`);
});
