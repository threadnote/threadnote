import {Array as EffectArray} from 'effect';
import * as SqliteClient from '@effect/sql-sqlite-bun/SqliteClient';
import * as SqlClient from 'effect/sql/SqlClient';
import {runtimeOpenTextDirectoryNameReader} from '@threadnote/platform/system';
import {fromPromise} from '@threadnote/platform/errors';
import {hasCodeGraphEmbeddingDemand} from '../vector/demand.js';
import {CodeGraphEmbeddingWorkerProcess} from '../runtime_ports.js';
import {codeGraphRepositoriesRoot} from '../layout.js';
import {Clock, Effect, FileSystem, Layer, Option, Path, Predicate, Schema} from 'effect';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {syncDirectoryBestEffort, syncWritableFile} from '@threadnote/platform/file/durability';
import {withExclusiveFileLock} from '@threadnote/platform/file/lock';
import {codeGraphDatabaseWriteLockPath, codeGraphLayout} from '../layout.js';
import {
  hasReleasableCodeGraphView,
  findVerifiedCodeGraphAnchorPath,
  readCodeGraphDatabaseViewAssociations,
} from '../view_associations.js';
import {codeGraphDatabasePaths} from '../maintenance.js';
import {type CodeGraphMaintenanceCoordinatorShape} from '../maintenance/coordinator.js';
import {compareCodeUnits} from '../ordering.js';
import {inspectCodeGraphStorage} from '../storage.js';
import {codeGraphStorageAccounting, type CodeGraphStoragePressure} from '../storage/pressure.js';
import {type CodeGraphRoutineMaintenanceResult} from '../store/models.js';
import {type RepositoryIdentity} from '../types.js';
import {resolveRepositoryIdentity} from '../repository.js';
import {CODE_GRAPH_WORKTREE_RECONCILIATION_CANDIDATE_LIMIT} from '../worktree_reconciliation.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export const CODE_GRAPH_LIFECYCLE_OPPORTUNITIES = [
  'startup',
  'catalog',
  'diagnostics',
  'status',
  'index-completion',
  'critical-error',
] as const;

export type CodeGraphLifecycleOpportunity = (typeof CODE_GRAPH_LIFECYCLE_OPPORTUNITIES)[number];

export interface CodeGraphLifecycleOpportunityTarget {
  readonly anchorIdentity?: RepositoryIdentity;
  /** Trusted local path used only to re-resolve a live anchor; never returned. */
  readonly anchorPath?: string;
  readonly checkoutId: string;
  readonly databasePath: string;
  readonly pressure?: Extract<CodeGraphStoragePressure, 'critical' | 'elevated'>;
  /** Path-free signal used by long-lived status polling to keep reconciliation cadence responsive. */
  readonly reconciliationPending?: boolean;
}

export type CodeGraphLifecycleOpportunityResult =
  | {readonly opportunity: CodeGraphLifecycleOpportunity; readonly state: 'no-target'}
  | {
      readonly opportunity: CodeGraphLifecycleOpportunity;
      readonly reason: 'deadline';
      readonly state: 'deferred';
    }
  | {
      readonly checkoutId: string;
      readonly opportunity: CodeGraphLifecycleOpportunity;
      readonly result: CodeGraphRoutineMaintenanceResult;
      readonly state: 'completed';
    };

const LIFECYCLE_OPPORTUNITY_CURSOR_LIMIT = 128;
export const CODE_GRAPH_LIFECYCLE_OPPORTUNITY_UNIT_MILLISECONDS = 2_000;
const LIFECYCLE_OPPORTUNITY_CURSOR_BYTES_LIMIT = 512;
const LIFECYCLE_OPPORTUNITY_CURSOR_SCHEMA_VERSION = 1 as const;
const LIFECYCLE_OPPORTUNITY_CURSOR_LOCK_OPTIONS = {
  retryIntervalMilliseconds: 10,
  staleAfterMilliseconds: 120_000,
  waitTimeoutMilliseconds: 0,
} as const;

interface PersistedLifecycleOpportunityCursor {
  readonly checkoutId: string;
  readonly databasePathDigest: string;
  readonly lane: CodeGraphLifecycleOpportunityUnitLane;
  readonly schemaVersion: typeof LIFECYCLE_OPPORTUNITY_CURSOR_SCHEMA_VERSION;
}

export type CodeGraphLifecycleOpportunityUnitLane = 'ordinary' | 'reconciliation' | 'residual' | 'rotating';

export interface CodeGraphLifecycleOpportunityUnit {
  readonly lane: CodeGraphLifecycleOpportunityUnitLane;
  readonly target: CodeGraphLifecycleOpportunityTarget;
}

class CodeGraphLifecycleOpportunityCursorError extends Schema.TaggedError<
  CodeGraphLifecycleOpportunityCursorError,
  {readonly brand: unique symbol}
>()('CodeGraphLifecycleOpportunityCursorError', {
  cause: Schema.optionalKey(Schema.Defect()),
  message: Schema.String,
}) {}

/** Read bounded active-pointer provenance without invoking Git on the healthy hot path. */
export const observeCodeGraphLifecycleOpportunityTargets = Effect.fn('codeGraph.observeLifecycleOpportunityTargets')(
  function* (threadnoteHome: string) {
    const path = yield* Path.Path;
    const databases = yield* codeGraphDatabasePaths(threadnoteHome);
    return yield* Effect.forEach(
      databases,
      databasePath =>
        Effect.gen(function* () {
          const checkoutId = path.basename(path.dirname(databasePath));
          const [observed, storage] = yield* Effect.all(
            [
              readCodeGraphDatabaseViewAssociations(threadnoteHome, databasePath, checkoutId),
              inspectCodeGraphStorage(threadnoteHome, checkoutId).pipe(Effect.orElseSucceed(() => undefined)),
            ],
            {concurrency: 2},
          );
          const pressure = storage?.state === 'available' ? codeGraphStorageAccounting(storage).pressure : undefined;
          // Only a pending reconciliation uses the anchor, so only then pay for the Git-verified read.
          const anchorPath =
            observed.missingViews.length === 0
              ? undefined
              : yield* findVerifiedCodeGraphAnchorPath(threadnoteHome, checkoutId, observed.views);
          return {
            ...(anchorPath === undefined ? {} : {anchorPath}),
            checkoutId,
            databasePath,
            ...(pressure === 'critical' || pressure === 'elevated' ? {pressure} : {}),
            reconciliationPending: observed.missingViews.length > 0,
          } satisfies CodeGraphLifecycleOpportunityTarget;
        }),
      {concurrency: 2},
    );
  },
);

/**
 * Await one zero-wait maintenance unit at a foreground lifecycle opportunity.
 * Pending cleanup and explicit diagnostics durably rotate database-by-lane;
 * healthy hot paths retain their in-process target rotation without cursor I/O.
 * A short-lived CLI therefore commits one bounded unit before exit.
 */
export function makeCodeGraphLifecycleOpportunityRunner() {
  const opportunityCursors = new Map<string, string>();
  return Effect.fn('codeGraph.runLifecycleOpportunity')(function* (input: {
    readonly maintenance: CodeGraphMaintenanceCoordinatorShape;
    readonly opportunity: CodeGraphLifecycleOpportunity;
    readonly pressure?: Extract<CodeGraphStoragePressure, 'critical' | 'elevated'>;
    readonly targets: readonly CodeGraphLifecycleOpportunityTarget[];
    readonly threadnoteHome: string;
  }) {
    const path = yield* Path.Path;
    const cursorKey = `${input.threadnoteHome}\0${input.opportunity}`;
    const memoryCursor = opportunityCursors.get(cursorKey);
    const units = codeGraphLifecycleOpportunityUnits(input.targets, input.opportunity);
    const persistentRotation = EffectArray.some(units, unit => unit.lane === 'reconciliation');
    const unit = persistentRotation
      ? yield* claimPersistedLifecycleOpportunityUnit({...input, units}).pipe(
          Effect.catch(() => Effect.sync(() => selectCodeGraphLifecycleOpportunityUnit(units, memoryCursor))),
        )
      : selectCodeGraphLifecycleOpportunityUnit(units, memoryCursor);
    if (unit === undefined) return {opportunity: input.opportunity, state: 'no-target'} as const;
    rememberOpportunityCursor(opportunityCursors, cursorKey, lifecycleOpportunityUnitKey(unit));
    const target = unit.target;

    let anchorIdentity = target.anchorIdentity;
    if (anchorIdentity !== undefined) {
      const layout = codeGraphLayout(path, input.threadnoteHome, anchorIdentity.checkoutId, anchorIdentity.worktreeId);
      if (anchorIdentity.checkoutId !== target.checkoutId || layout.databasePath !== target.databasePath) {
        anchorIdentity = undefined;
      }
    }
    const pressure = target.pressure ?? input.pressure;
    const tick = {
      ...(anchorIdentity === undefined ? {} : {allowIndexPreparation: true as const, anchorIdentity}),
      ...(anchorIdentity === undefined && target.anchorPath !== undefined
        ? {allowIndexPreparation: true as const, anchorPath: target.anchorPath}
        : {}),
      automaticTail: false,
      checkoutId: target.checkoutId,
      databasePath: target.databasePath,
      joinActive: false,
      ...(pressure === undefined ? {} : {pressure}),
      threadnoteHome: input.threadnoteHome,
      writerLockPath: codeGraphDatabaseWriteLockPath(path, input.threadnoteHome, target.checkoutId),
    } as const;
    const observed = yield* (
      unit.lane === 'ordinary'
        ? input.maintenance.kickOrdinary(tick)
        : unit.lane === 'reconciliation'
          ? input.maintenance.kickReconciliation(tick)
          : unit.lane === 'residual'
            ? input.maintenance.kickResidual(tick)
            : input.maintenance.tick(tick)
    ).pipe(Effect.timeoutOption(CODE_GRAPH_LIFECYCLE_OPPORTUNITY_UNIT_MILLISECONDS));
    if (Option.isNone(observed)) {
      return {opportunity: input.opportunity, reason: 'deadline', state: 'deferred'} as const;
    }
    return {
      checkoutId: target.checkoutId,
      opportunity: input.opportunity,
      result: observed.value,
      state: 'completed',
    } as const;
  });
}

export const runCodeGraphLifecycleOpportunity = makeCodeGraphLifecycleOpportunityRunner();

/** @internal Pure round-robin selector retained for fairness properties. */
export function selectCodeGraphLifecycleOpportunityTarget(
  targets: readonly CodeGraphLifecycleOpportunityTarget[],
  cursor?: string,
): CodeGraphLifecycleOpportunityTarget | undefined {
  const unique = new Map<string, CodeGraphLifecycleOpportunityTarget>();
  for (const target of targets) {
    if (/^[0-9a-f]{64}$/u.test(target.checkoutId) && target.databasePath.length > 0) {
      unique.set(lifecycleTargetKey(target), target);
    }
  }
  const ordered = [...unique.entries()].sort(([left], [right]) => compareCodeUnits(left, right));
  if (ordered.length === 0) return undefined;
  if (cursor === undefined) {
    return (Option.getOrUndefined(
      EffectArray.findFirst(
        ordered,
        ([, target]) =>
          target.reconciliationPending === true &&
          (target.anchorIdentity !== undefined || target.anchorPath !== undefined),
      ),
    ) ?? ordered[0])[1];
  }
  return (Option.getOrUndefined(EffectArray.findFirst(ordered, ([key]) => compareCodeUnits(key, cursor) > 0)) ??
    ordered[0])[1];
}

/** @internal Plan one deterministic bounded ring without deriving deletion authority. */
export function codeGraphLifecycleOpportunityUnits(
  targets: readonly CodeGraphLifecycleOpportunityTarget[],
  opportunity: CodeGraphLifecycleOpportunity,
): readonly CodeGraphLifecycleOpportunityUnit[] {
  const ordered = orderedCodeGraphLifecycleOpportunityTargets(targets);
  if (opportunity === 'index-completion') {
    return EffectArray.map(ordered, target => ({lane: 'ordinary', target}));
  }
  const reconciliation = EffectArray.filter(
    ordered,
    target =>
      (opportunity === 'diagnostics' || target.reconciliationPending === true) &&
      (target.anchorIdentity !== undefined || target.anchorPath !== undefined),
  );
  if (reconciliation.length === 0) return EffectArray.map(ordered, target => ({lane: 'rotating', target}));
  return [
    ...EffectArray.map(reconciliation, target => ({lane: 'reconciliation' as const, target})),
    ...EffectArray.map(ordered, target => ({lane: 'ordinary' as const, target})),
    ...EffectArray.map(ordered, target => ({lane: 'residual' as const, target})),
  ];
}

/** @internal Pure round-robin unit selector retained for fairness properties. */
export function selectCodeGraphLifecycleOpportunityUnit(
  units: readonly CodeGraphLifecycleOpportunityUnit[],
  cursor?: string,
): CodeGraphLifecycleOpportunityUnit | undefined {
  if (units.length === 0) return undefined;
  if (cursor === undefined) return units[0];
  const cursorIndex = Option.getOrElse(
    EffectArray.findFirstIndex(units, unit => lifecycleOpportunityUnitKey(unit) === cursor),
    () => -1,
  );
  return cursorIndex < 0 ? units[0] : units[(cursorIndex + 1) % units.length];
}

function lifecycleTargetKey(target: CodeGraphLifecycleOpportunityTarget): string {
  return `${target.checkoutId}\0${target.databasePath}`;
}

function lifecycleOpportunityUnitKey(unit: CodeGraphLifecycleOpportunityUnit): string {
  return `${unit.lane}\0${lifecycleTargetKey(unit.target)}`;
}

function orderedCodeGraphLifecycleOpportunityTargets(
  targets: readonly CodeGraphLifecycleOpportunityTarget[],
): readonly CodeGraphLifecycleOpportunityTarget[] {
  const unique = new Map<string, CodeGraphLifecycleOpportunityTarget>();
  for (const target of targets) {
    if (/^[0-9a-f]{64}$/u.test(target.checkoutId) && target.databasePath.length > 0) {
      unique.set(lifecycleTargetKey(target), target);
    }
  }
  return EffectArray.map(
    [...unique.entries()].sort(([left], [right]) => compareCodeUnits(left, right)),
    ([, target]) => target,
  );
}

const claimPersistedLifecycleOpportunityUnit = Effect.fn('codeGraph.claimLifecycleOpportunityUnit')(function* (input: {
  readonly opportunity: CodeGraphLifecycleOpportunity;
  readonly threadnoteHome: string;
  readonly units: readonly CodeGraphLifecycleOpportunityUnit[];
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(input.threadnoteHome, 'locks', 'indexes', 'code-graph', 'lifecycle-opportunities');
  const cursorPath = path.join(root, `${input.opportunity}.cursor-v1.json`);
  const lockPath = path.join(root, `${input.opportunity}.cursor.lock`);
  return yield* withExclusiveFileLock(
    fs,
    lockPath,
    LIFECYCLE_OPPORTUNITY_CURSOR_LOCK_OPTIONS,
    Effect.gen(function* () {
      const persisted = yield* readPersistedLifecycleOpportunityCursor(fs, cursorPath);
      const cursor = persistedLifecycleOpportunityUnitKey(input.units, persisted);
      const selected = selectCodeGraphLifecycleOpportunityUnit(input.units, cursor);
      if (selected === undefined) return undefined;
      yield* writePersistedLifecycleOpportunityCursor(fs, path, root, cursorPath, {
        checkoutId: selected.target.checkoutId,
        databasePathDigest: sha256HexSync(selected.target.databasePath),
        lane: selected.lane,
        schemaVersion: LIFECYCLE_OPPORTUNITY_CURSOR_SCHEMA_VERSION,
      });
      return selected;
    }),
  );
});

function readPersistedLifecycleOpportunityCursor(
  fs: FileSystem.FileSystem,
  cursorPath: string,
): Effect.Effect<PersistedLifecycleOpportunityCursor | undefined, CodeGraphLifecycleOpportunityCursorError> {
  return Effect.gen(function* () {
    if (!(yield* fs.exists(cursorPath))) return undefined;
    if (Option.isSome(yield* fs.readLink(cursorPath).pipe(Effect.option))) {
      return yield* CodeGraphLifecycleOpportunityCursorError.make({message: 'Lifecycle cursor is not a file.'});
    }
    const info = yield* fs.stat(cursorPath);
    if (info.type !== 'File' || Number(info.size) > LIFECYCLE_OPPORTUNITY_CURSOR_BYTES_LIMIT) return undefined;
    const content = yield* fs.readFileString(cursorPath);
    if (new TextEncoder().encode(content).byteLength > LIFECYCLE_OPPORTUNITY_CURSOR_BYTES_LIMIT) return undefined;
    return decodePersistedLifecycleOpportunityCursor(content);
  }).pipe(
    Effect.mapError(() => CodeGraphLifecycleOpportunityCursorError.make({message: 'Could not read lifecycle cursor.'})),
  );
}

const writePersistedLifecycleOpportunityCursor = Effect.fn('codeGraph.writeLifecycleOpportunityCursor')(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
  cursorPath: string,
  cursor: PersistedLifecycleOpportunityCursor,
) {
  if (Option.isSome(yield* fs.readLink(cursorPath).pipe(Effect.option))) {
    return yield* CodeGraphLifecycleOpportunityCursorError.make({message: 'Lifecycle cursor is not a file.'});
  }
  const content = `${JSON.stringify(cursor)}\n`;
  if (new TextEncoder().encode(content).byteLength > LIFECYCLE_OPPORTUNITY_CURSOR_BYTES_LIMIT) {
    return yield* CodeGraphLifecycleOpportunityCursorError.make({message: 'Lifecycle cursor is too large.'});
  }
  const temporary = path.join(root, `.${path.basename(cursorPath)}.tmp`);
  yield* Effect.gen(function* () {
    // The opportunity lock gives this publication path a single writer. Reuse
    // one deterministic temporary so a hard crash can strand at most one file,
    // and the next claim recovers it before publishing.
    yield* fs.remove(temporary, {force: true});
    yield* fs.writeFileString(temporary, content, {flag: 'wx', mode: 0o600});
    yield* syncWritableFile(fs, temporary);
    if (Option.isSome(yield* fs.readLink(cursorPath).pipe(Effect.option))) {
      return yield* CodeGraphLifecycleOpportunityCursorError.make({message: 'Lifecycle cursor changed type.'});
    }
    yield* fs.rename(temporary, cursorPath);
    yield* syncDirectoryBestEffort(fs, root);
  }).pipe(Effect.ensuring(fs.remove(temporary, {force: true}).pipe(Effect.ignore)));
});

function decodePersistedLifecycleOpportunityCursor(content: string): PersistedLifecycleOpportunityCursor | undefined {
  try {
    const parsed: unknown = JSON.parse(content);
    if (!Predicate.isObject(parsed)) return undefined;
    if (
      parsed.schemaVersion !== LIFECYCLE_OPPORTUNITY_CURSOR_SCHEMA_VERSION ||
      typeof parsed.checkoutId !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(parsed.checkoutId) ||
      typeof parsed.databasePathDigest !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(parsed.databasePathDigest) ||
      !isCodeGraphLifecycleOpportunityUnitLane(parsed.lane)
    ) {
      return undefined;
    }
    return {
      checkoutId: parsed.checkoutId,
      databasePathDigest: parsed.databasePathDigest,
      lane: parsed.lane,
      schemaVersion: LIFECYCLE_OPPORTUNITY_CURSOR_SCHEMA_VERSION,
    };
  } catch {
    return undefined;
  }
}

function persistedLifecycleOpportunityUnitKey(
  units: readonly CodeGraphLifecycleOpportunityUnit[],
  cursor: PersistedLifecycleOpportunityCursor | undefined,
): string | undefined {
  if (cursor === undefined) return undefined;
  const unit = Option.getOrUndefined(
    EffectArray.findFirst(
      units,
      candidate =>
        candidate.lane === cursor.lane &&
        candidate.target.checkoutId === cursor.checkoutId &&
        sha256HexSync(candidate.target.databasePath) === cursor.databasePathDigest,
    ),
  );
  return unit === undefined ? undefined : lifecycleOpportunityUnitKey(unit);
}

function isCodeGraphLifecycleOpportunityUnitLane(value: unknown): value is CodeGraphLifecycleOpportunityUnitLane {
  return value === 'ordinary' || value === 'reconciliation' || value === 'residual' || value === 'rotating';
}

function rememberOpportunityCursor(cursors: Map<string, string>, key: string, cursor: string): void {
  cursors.delete(key);
  cursors.set(key, cursor);
  while (cursors.size > LIFECYCLE_OPPORTUNITY_CURSOR_LIMIT) {
    const oldest = cursors.keys().next().value;
    if (oldest === undefined) break;
    cursors.delete(oldest);
  }
}

/** Dedicated metadata connection: native SQLite lock waits must fit inside the optional probe budget. */
const readExistingEmbeddingDemandCatalog = (databasePath: string) =>
  Effect.scoped(
    Layer.build(
      SqliteClient.layer({
        filename: databasePath,
        readonly: true,
        readwrite: false,
        create: false,
        disableWAL: true,
        busyTimeout: 50,
      }),
    ).pipe(
      Effect.flatMap(context =>
        Effect.flatMap(SqlClient.SqlClient, hasCodeGraphEmbeddingDemand).pipe(Effect.provide(context)),
      ),
    ),
  );

/** Startup may resume recorded work, but never discover views to enqueue new work. */
export const resumeExistingCodeGraphEmbeddingDemand = Effect.fn('codeGraph.resumeExistingEmbeddingDemand')(function* (
  threadnoteHome: string,
  options: {
    /** @internal Directory lifetime seam for interruption and catalog-order tests. */
    readonly openDirectory?: typeof runtimeOpenTextDirectoryNameReader;
    /** @internal Metadata-read lifetime seam; production always uses the dedicated read-only client. */
    readonly beforeReadCatalog?: (databasePath: string) => Effect.Effect<void>;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const worker = yield* Effect.serviceOption(CodeGraphEmbeddingWorkerProcess);
  if (Option.isNone(worker)) return false;
  const repositories = codeGraphRepositoriesRoot(path, threadnoteHome);
  const probe = Effect.acquireUseRelease(
    fromPromise('codeGraph.resumeEmbeddingDemand.openDirectory', () =>
      (options.openDirectory ?? runtimeOpenTextDirectoryNameReader)(repositories),
    ),
    directory =>
      Effect.gen(function* () {
        if (Option.isSome(yield* fs.readLink(repositories).pipe(Effect.option))) return false;
        do {
          const page = yield* fromPromise('codeGraph.resumeEmbeddingDemand.readPage', () => directory.readPage(64));
          for (const checkoutId of page.names) {
            if (!/^[a-f0-9]{64}$/u.test(checkoutId)) continue;
            const pending = yield* Effect.gen(function* () {
              const layout = codeGraphLayout(
                path,
                threadnoteHome,
                checkoutId,
                Effect2.pipe('0', EffectString.repeat(64)),
              );
              if (Option.isSome(yield* fs.readLink(layout.repositoryRoot).pipe(Effect.option))) return false;
              if (Option.isSome(yield* fs.readLink(layout.databasePath).pipe(Effect.option))) return false;
              if (!(yield* fs.exists(layout.databasePath))) return false;
              yield* options.beforeReadCatalog?.(layout.databasePath) ?? Effect.void;
              return yield* readExistingEmbeddingDemandCatalog(layout.databasePath);
            }).pipe(
              Effect.catchTags({
                SqlError: () => Effect.succeed(false),
                CodeGraphStoreError: () => Effect.succeed(false),
                PlatformError: () => Effect.succeed(false),
              }),
              Effect.timeoutOption(200),
            );
            yield* Effect.yieldNow;
            if (Option.isSome(pending) && pending.value) return true;
          }
          if (page.done) return false;
          yield* Effect.yieldNow;
        } while (true);
      }),
    directory =>
      fromPromise('codeGraph.resumeEmbeddingDemand.closeDirectory', () => directory.close()).pipe(Effect.ignoreCause),
  ).pipe(Effect.orElseSucceed(() => false));
  const pending = yield* probe;
  return pending ? yield* worker.value.wake(threadnoteHome).pipe(Effect.orElseSucceed(() => false)) : false;
});

type CodeGraphIndexCompletionTarget = Pick<RepositoryIdentity, 'checkoutId'> & {
  readonly databasePath: string;
  readonly scopeId?: string;
};

/** Run the one bounded maintenance unit that every build owes at completion, whether it succeeded or not. */
export const runCodeGraphIndexCompletionOpportunity = (
  maintenance: CodeGraphMaintenanceCoordinatorShape,
  anchorIdentity: RepositoryIdentity,
  layout: CodeGraphIndexCompletionTarget,
  threadnoteHome: string,
) =>
  runCodeGraphLifecycleOpportunity({
    maintenance,
    opportunity: 'index-completion',
    targets: [
      {
        anchorIdentity,
        ...(layout.scopeId === undefined ? {} : {anchorScopeId: layout.scopeId}),
        checkoutId: layout.checkoutId,
        databasePath: layout.databasePath,
      },
    ],
    threadnoteHome,
  });

/** A successful build drains superseded snapshot rows for at most this long. */
export const CODE_GRAPH_INDEX_COMPLETION_DRAIN_MILLISECONDS = 30_000;
/**
 * The drain runs pages for this long between pauses. Pages are fast, so a pause after each one would make the drain
 * mostly sleep. The slice is shorter than the pause, so the lock is free most of the time for callers that wait for it
 * only briefly or not at all.
 */
export const CODE_GRAPH_INDEX_COMPLETION_DRAIN_SLICE_MILLISECONDS = 100;
/** Pause between drain slices; longer than the 100 ms lock retry, so a waiting writer takes the lock first. */
export const CODE_GRAPH_INDEX_COMPLETION_DRAIN_GAP_MILLISECONDS = 250;
const CACHE_CLEANUP = new Set(['file-blob-cache', 'materialized-shard-cache']);

/**
 * After a successful build, keep running ordinary maintenance pages while they report remaining work, so superseded
 * snapshots that a deferred build drain left behind do not build up. Each page takes the writer lock without waiting,
 * and regular pauses let other writers in. The drain ends when work runs out, a page defers or is skipped, makes no
 * progress, cache cleanup starts, or the budget ends. The coordinator's automatic tail runs detached, so a short-lived
 * CLI would exit before it drains.
 */
export const drainCodeGraphAfterBuild = Effect.fn('codeGraph.drainAfterBuild')(function* (
  maintenance: CodeGraphMaintenanceCoordinatorShape,
  layout: CodeGraphIndexCompletionTarget,
  threadnoteHome: string,
) {
  const path = yield* Path.Path;
  const tick = {
    automaticTail: false,
    checkoutId: layout.checkoutId,
    databasePath: layout.databasePath,
    joinActive: false,
    threadnoteHome,
    writerLockPath: codeGraphDatabaseWriteLockPath(path, threadnoteHome, layout.checkoutId),
  } as const;
  const startedAt = yield* Clock.currentTimeMillis;
  const drainUntil = startedAt + CODE_GRAPH_INDEX_COMPLETION_DRAIN_MILLISECONDS;
  let pauseAt = startedAt + CODE_GRAPH_INDEX_COMPLETION_DRAIN_SLICE_MILLISECONDS;
  let pages = 0;
  while ((yield* Clock.currentTimeMillis) < drainUntil) {
    const page = yield* maintenance
      .kickOrdinary(tick)
      .pipe(Effect.timeoutOption(CODE_GRAPH_LIFECYCLE_OPPORTUNITY_UNIT_MILLISECONDS));
    pages += 1;
    if (
      Option.isNone(page) ||
      page.value.state !== 'completed' ||
      !page.value.remaining ||
      CACHE_CLEANUP.has(page.value.cleanup) ||
      page.value.rowsDeleted + page.value.expiredLeases + page.value.retiredSnapshots === 0
    )
      break;
    if ((yield* Clock.currentTimeMillis) >= pauseAt) {
      yield* Effect.sleep(CODE_GRAPH_INDEX_COMPLETION_DRAIN_GAP_MILLISECONDS);
      pauseAt = (yield* Clock.currentTimeMillis) + CODE_GRAPH_INDEX_COMPLETION_DRAIN_SLICE_MILLISECONDS;
    }
  }
  return pages;
});

/** Pages without progress allowed beyond one full turn of the reconciliation cursor. */
const CODE_GRAPH_RELEASE_EXTRA_IDLE_PAGES = 2;

/** One explicit command or build may spend this long releasing graph views of removed worktrees. */
export const CODE_GRAPH_REMOVED_WORKTREE_RELEASE_MILLISECONDS = 15_000;

/**
 * Release the graph views of removed Git worktrees before a short-lived command exits. Unlike the rotating
 * opportunity, each unit may use the whole remaining budget, because one page needs Git and a worker process.
 * Without the writer, a Git-free folder check and then a registry check prove that a release is possible; a folder
 * that Git still registers (an unmounted disk) costs no maintenance call. Pages that make no progress are bounded
 * by the page count. The whole effect, checks included, stays inside the budget. Failures never reach the caller.
 */
export const releaseRemovedWorktreeViews = Effect.fn('codeGraph.releaseRemovedWorktreeViews')(function* (
  maintenance: CodeGraphMaintenanceCoordinatorShape,
  target: {
    readonly anchorIdentity?: RepositoryIdentity;
    readonly anchorPath?: string;
    readonly checkoutId: string;
    readonly databasePath: string;
  },
  threadnoteHome: string,
  options: {readonly deadlineMilliseconds?: number} = {},
) {
  const path = yield* Path.Path;
  const deadline =
    options.deadlineMilliseconds ?? (yield* Clock.currentTimeMillis) + CODE_GRAPH_REMOVED_WORKTREE_RELEASE_MILLISECONDS;
  const run = Effect.gen(function* () {
    const observe = readCodeGraphDatabaseViewAssociations(threadnoteHome, target.databasePath, target.checkoutId);
    let observed = yield* observe;
    if (observed.missingViews.length === 0) return;
    const anchor =
      target.anchorIdentity ??
      (target.anchorPath === undefined ? undefined : yield* resolveRepositoryIdentity(target.anchorPath));
    if (anchor === undefined || anchor.checkoutId !== target.checkoutId) return;
    if (!(yield* hasReleasableCodeGraphView(threadnoteHome, anchor, observed.missingViews))) return;
    const tick = {
      allowIndexPreparation: true,
      anchorIdentity: anchor,
      automaticTail: false,
      checkoutId: target.checkoutId,
      databasePath: target.databasePath,
      joinActive: false,
      threadnoteHome,
      writerLockPath: codeGraphDatabaseWriteLockPath(path, threadnoteHome, target.checkoutId),
    } as const;
    let idlePages = 0;
    while (true) {
      const page = yield* maintenance.kickReconciliation(tick);
      if (page.state === 'skipped') return;
      if (page.state === 'deferred') {
        const busy =
          page.reason === 'writer-busy' || page.reason === 'home-tick-active' || page.reason === 'external-maintenance';
        if (!busy) return;
        yield* Effect.sleep(CODE_GRAPH_INDEX_COMPLETION_DRAIN_GAP_MILLISECONDS);
        continue;
      }
      const prepared = page.cleanup === 'reconciliation-index' || page.cleanup === 'schema-migration';
      const viewsBefore = observed.views.length;
      observed = yield* observe;
      if (observed.missingViews.length === 0) return;
      if (!(yield* hasReleasableCodeGraphView(threadnoteHome, anchor, observed.missingViews))) return;
      // Every removal makes the set of active views smaller, so progress keeps the loop finite.
      if (prepared || observed.views.length < viewsBefore) {
        idlePages = 0;
        continue;
      }
      // One transient page (for example a worker timeout) must not end the release.
      idlePages += 1;
      const pageLimit =
        Math.ceil(observed.views.length / CODE_GRAPH_WORKTREE_RECONCILIATION_CANDIDATE_LIMIT) +
        CODE_GRAPH_RELEASE_EXTRA_IDLE_PAGES;
      if (idlePages >= pageLimit) return;
      yield* Effect.sleep(CODE_GRAPH_INDEX_COMPLETION_DRAIN_GAP_MILLISECONDS);
    }
  });
  yield* run.pipe(Effect.timeoutOption(Math.max(0, deadline - (yield* Clock.currentTimeMillis))), Effect.ignore);
});

/** After a build, release views of removed worktrees first, so the drain also deletes their snapshot rows. Never fails. */
export const releaseAndDrainCodeGraphAfterBuild = Effect.fn('codeGraph.releaseAndDrainAfterBuild')(function* (
  maintenance: CodeGraphMaintenanceCoordinatorShape,
  layout: CodeGraphIndexCompletionTarget,
  anchorIdentity: RepositoryIdentity,
  threadnoteHome: string,
) {
  yield* releaseRemovedWorktreeViews(
    maintenance,
    {anchorIdentity, checkoutId: layout.checkoutId, databasePath: layout.databasePath},
    threadnoteHome,
  );
  yield* drainCodeGraphAfterBuild(maintenance, layout, threadnoteHome).pipe(Effect.ignore);
});
