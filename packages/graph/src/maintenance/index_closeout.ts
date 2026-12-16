import {Cause, Clock, Effect, Option, Path, Schema} from 'effect';
import {codeGraphLayout} from '../layout.js';
import {
  CodeGraphCompactionSpaceError,
  compactCodeGraphStorage,
  describeCodeGraphCompactionSpace,
  type CodeGraphCompactionSummary,
} from '../storage.js';
import {type CodeGraphRoutineMaintenanceResult} from '../store/models.js';
import {classifyCodeGraphStoreFailure} from '../store/failure.js';
import {type CodeGraphStoreFailureCode} from '../types.js';
import {CodeGraphStore} from '../store.js';
import {CODE_GRAPH_CLEANUP_YIELD_MILLISECONDS} from '../store/session.js';
import {codeGraphRetiredBacklogAfter} from '../store/routine_cleanup.js';

/**
 * Time budget for the routine drain that one index closeout runs before compaction. A retired snapshot of a large
 * repository holds millions of rows (pages delete about 5,000 rows each), so a page count limit left most of it in
 * place and its pages never became free. On a large database each small page rewrites index pages of the whole range,
 * at about 1,000 rows per second, so this budget drains a small snapshot only. When a retired backlog remains, the
 * result names `graph compact`, which deletes retired rows in large statements and then runs VACUUM.
 */
export const CODE_GRAPH_INDEX_CLOSEOUT_MAINTENANCE_BUDGET_MILLISECONDS = 120_000;
/** Work time between pauses; a pause lets a foreground writer that polls the writer gate take it. */
const CLOSEOUT_WORK_SLICE_MILLISECONDS = 200;
/**
 * Longest continuous wait for another writer (a detached collector, an MCP server, another index). Pages take the
 * writer gate without waiting, so closeout retries a deferred page instead of ending the drain at the first contention.
 */
export const CODE_GRAPH_INDEX_CLOSEOUT_DEFERRAL_WAIT_MILLISECONDS = 5_000;
/**
 * Stop after this many pages in a row that neither delete nor scan anything (for example, a protected unit).
 * A cache scan that advances its cursor counts as progress; the time budget bounds long scans.
 */
export const CODE_GRAPH_INDEX_CLOSEOUT_IDLE_PAGE_LIMIT = 64;
const millisecondsNow = Effect.map(Clock.currentTimeNanos, nanos => Number(nanos / 1_000_000n));

type DeferredPage = Extract<CodeGraphRoutineMaintenanceResult, {readonly state: 'deferred'}>;
type SkippedPage = Extract<CodeGraphRoutineMaintenanceResult, {readonly state: 'skipped'}>;

/** Short-lived contention; owner and sidecar deferrals do not clear within a closeout, so they stop at once. */
const RETRYABLE_DEFERRALS: ReadonlySet<DeferredPage['reason']> = new Set([
  'external-maintenance',
  'home-tick-active',
  'snapshot-busy',
  'worktree-busy',
  'writer-busy',
]);

/** Why the closeout drain stopped. `complete` is the only stop with no remaining work. */
export type CodeGraphIndexCloseoutMaintenanceStop =
  | 'complete'
  | 'maintenance-error'
  | 'no-progress'
  | 'store-unavailable'
  | 'time-budget'
  | DeferredPage['reason']
  | SkippedPage['reason'];

/** Closed next steps; the CLI and Manager render them, so they never carry paths or messages. */
export type CodeGraphIndexCloseoutNext =
  | 'detached-maintenance-continues'
  | 'free-disk-space'
  | 'rerun-graph-compact'
  | 'rerun-graph-compact-with-temp-dir-on-another-volume'
  | 'run-graph-compact'
  | 'rerun-graph-index'
  | 'retry-when-idle';

/** Plain sentence with the exact command for one closed next step. The JSON output keeps the code. */
export function describeCodeGraphIndexCloseoutNext(
  next: CodeGraphIndexCloseoutNext | undefined,
  after: 'cleanup' | 'compaction',
): string {
  switch (next) {
    case 'detached-maintenance-continues':
      return 'the cleanup resumes at the next `threadnote graph index`';
    case 'free-disk-space':
      return 'free disk space, then run `threadnote graph compact`';
    case 'rerun-graph-compact':
      return 'run `threadnote graph compact` again';
    case 'rerun-graph-compact-with-temp-dir-on-another-volume':
      return 'run `threadnote graph compact --temp-dir /path/on/another/volume`';
    case 'run-graph-compact':
      return 'run `threadnote graph compact`';
    case 'rerun-graph-index':
      return 'run `threadnote graph index` again';
    case 'retry-when-idle':
    case undefined:
      return after === 'cleanup'
        ? 'run `threadnote graph index` again later'
        : 'wait for the build or maintenance to finish, then run `threadnote graph compact` again';
  }
}

/** Figures of a compaction refused for lack of disk space; the volume and directory say where the space is missing. */
export interface CodeGraphIndexCompactionSpace {
  readonly availableBytes: number;
  readonly databaseVolumeBytes: number;
  readonly directory: string;
  readonly requiredBytes: number;
  readonly temporaryVolumeBytes: number;
  readonly volume: CodeGraphCompactionSpaceError['volume'];
}

/** The complete human line for the compaction outcome of an index closeout; call it when `compactionReason` is set. */
export function describeCodeGraphIndexCloseoutCompaction(
  storage: Pick<
    CodeGraphIndexStorageCloseout,
    'compaction' | 'compactionNext' | 'compactionReason' | 'compactionSpace'
  >,
): string {
  const space = storage.compactionSpace;
  const next = describeCodeGraphIndexCloseoutNext(storage.compactionNext, 'compaction');
  const head = `Storage compaction ${storage.compaction} (${storage.compactionReason})`;
  if (space === undefined) return `${head}; next: ${next}.`;
  const other =
    storage.compactionNext === 'rerun-graph-compact-with-temp-dir-on-another-volume'
      ? `, which needs ${space.temporaryVolumeBytes.toLocaleString()} bytes free on that volume`
      : '';
  return `${head}: it ${describeCodeGraphCompactionSpace(space)}; next: ${next}${other}.`;
}

export interface CodeGraphIndexStorageCloseout {
  readonly compaction: CodeGraphCompactionSummary['action'] | 'failed';
  /** Present when compaction was deferred or failed. */
  readonly compactionNext?: CodeGraphIndexCloseoutNext;
  /** Present when compaction was deferred or failed: the deferral reason or the classified failure. */
  readonly compactionReason?:
    NonNullable<CodeGraphCompactionSummary['reason']> | 'insufficient-disk-space' | CodeGraphStoreFailureCode;
  /** Present when compaction failed for lack of disk space. */
  readonly compactionSpace?: CodeGraphIndexCompactionSpace;
  /** Classified store failure when a maintenance page failed. */
  readonly maintenanceFailure?: CodeGraphStoreFailureCode;
  /** Present when maintenance work remains. */
  readonly maintenanceNext?: CodeGraphIndexCloseoutNext;
  readonly maintenancePages: number;
  /** True when work remains after the drain; `maintenanceStop` says why it stopped. */
  readonly maintenanceRemaining: boolean;
  readonly maintenanceStop: CodeGraphIndexCloseoutMaintenanceStop;
  readonly reclaimedBytes: number;
  readonly retiredSnapshots: number;
  readonly rowsDeleted: number;
}

/**
 * After an index, retire and prune superseded snapshots in bounded routine pages, then run the guarded
 * compaction. Compaction keeps its own thresholds, locks and zero-wait deferral: it does not VACUUM while a
 * build, a maintenance task or an SQLite reader holds the database. A failure here never fails the index, but
 * every stop and failure carries a closed reason and a next step.
 */
export const closeOutCodeGraphIndexStorage = Effect.fn('codeGraph.closeOutIndexStorage')(function* (input: {
  readonly checkoutId: string;
  readonly threadnoteHome: string;
  readonly worktreeId: string;
}) {
  const path = yield* Path.Path;
  // Callers without the store service (narrow test layers) skip the routine drain; compaction still applies.
  const store = yield* Effect.serviceOption(CodeGraphStore);
  const layout = codeGraphLayout(path, input.threadnoteHome, input.checkoutId, input.worktreeId);
  let maintenancePages = 0;
  let maintenanceRemaining = false;
  let maintenanceStop: CodeGraphIndexCloseoutMaintenanceStop = 'store-unavailable';
  let maintenanceFailure: CodeGraphStoreFailureCode | undefined;
  let retiredSnapshots = 0;
  let rowsDeleted = 0;
  let idlePages = 0;
  // True while the last page deleted retired-snapshot rows; such a backlog drains far faster in `graph compact`.
  let retiredBacklog = false;
  let deferredSince: number | undefined;
  const started = yield* millisecondsNow;
  const deadline = started + CODE_GRAPH_INDEX_CLOSEOUT_MAINTENANCE_BUDGET_MILLISECONDS;
  let sliceStarted = started;
  while (Option.isSome(store)) {
    const now = yield* millisecondsNow;
    if (now >= deadline) {
      maintenanceRemaining = true;
      maintenanceStop = 'time-budget';
      break;
    }
    // Pages release the writer gate between them; like other detached collectors, pause so foreground work wins.
    // A deferral streak already pauses before each attempt.
    if (deferredSince === undefined && now - sliceStarted >= CLOSEOUT_WORK_SLICE_MILLISECONDS) {
      yield* Effect.sleep(CODE_GRAPH_CLEANUP_YIELD_MILLISECONDS);
      sliceStarted = yield* millisecondsNow;
    }
    const page = yield* store.value
      .runRoutineMaintenance(layout.databasePath, {
        checkoutId: input.checkoutId,
        threadnoteHome: input.threadnoteHome,
      })
      .pipe(
        Effect.map(result => ({result, state: 'page'}) as const),
        recoverCauseExceptInterruption(cause => ({cause, state: 'error'}) as const),
      );
    if (page.state === 'error') {
      maintenanceRemaining = true;
      maintenanceStop = 'maintenance-error';
      maintenanceFailure = classifyCodeGraphStoreFailure('code graph index closeout', Cause.squash(page.cause)).code;
      break;
    }
    const result = page.result;
    if (result.state === 'skipped') {
      // Only a missing database means there is nothing to clean; other skips leave the work unknown.
      maintenanceRemaining = result.reason !== 'database-missing';
      maintenanceStop = result.reason;
      break;
    }
    if (result.state === 'deferred') {
      const deferredAt = yield* millisecondsNow;
      deferredSince ??= deferredAt;
      if (
        !RETRYABLE_DEFERRALS.has(result.reason) ||
        deferredAt - deferredSince >= CODE_GRAPH_INDEX_CLOSEOUT_DEFERRAL_WAIT_MILLISECONDS
      ) {
        maintenanceRemaining = true;
        maintenanceStop = result.reason;
        break;
      }
      yield* Effect.sleep(CODE_GRAPH_CLEANUP_YIELD_MILLISECONDS);
      continue;
    }
    deferredSince = undefined;
    retiredBacklog = codeGraphRetiredBacklogAfter(retiredBacklog, result);
    maintenancePages += 1;
    retiredSnapshots += result.retiredSnapshots;
    rowsDeleted += result.rowsDeleted;
    maintenanceRemaining = result.remaining;
    if (!result.remaining) {
      maintenanceStop = 'complete';
      break;
    }
    idlePages =
      result.expiredLeases + result.retiredSnapshots + result.rowsDeleted + (result.scannedRows ?? 0) === 0
        ? idlePages + 1
        : 0;
    if (idlePages >= CODE_GRAPH_INDEX_CLOSEOUT_IDLE_PAGE_LIMIT) {
      maintenanceStop = 'no-progress';
      break;
    }
  }
  const outcome = yield* compactCodeGraphStorage(input.threadnoteHome, input.checkoutId, {dryRun: false}).pipe(
    Effect.map(summary => compactionOutcome(summary)),
    recoverCauseExceptInterruption(cause => codeGraphIndexCloseoutCompactionFailure(Cause.squash(cause))),
  );
  const backlogRemains = maintenanceRemaining && retiredBacklog;
  // The space check sized VACUUM with the retired rows still in place; `graph compact` deletes them first.
  const compaction =
    backlogRemains && outcome.compactionNext === 'free-disk-space'
      ? {...outcome, compactionNext: 'run-graph-compact' as const}
      : outcome;
  return {
    ...compaction,
    ...(maintenanceFailure === undefined ? {} : {maintenanceFailure}),
    ...(maintenanceRemaining
      ? {
          maintenanceNext:
            backlogRemains && maintenanceStop === 'time-budget'
              ? ('run-graph-compact' as const)
              : maintenanceNext(maintenanceStop, maintenanceFailure),
        }
      : {}),
    maintenancePages,
    maintenanceRemaining,
    maintenanceStop,
    retiredSnapshots,
    rowsDeleted,
  } satisfies CodeGraphIndexStorageCloseout;
});

function maintenanceNext(
  stop: CodeGraphIndexCloseoutMaintenanceStop,
  failure: CodeGraphStoreFailureCode | undefined,
): CodeGraphIndexCloseoutNext {
  if (failure !== undefined) return failureNext(failure, 'rerun-graph-index');
  switch (stop) {
    case 'no-progress':
    case 'time-budget':
    case 'writer-busy':
      // Cleanup cursors persist, and detached collectors and the next lease or index resume them.
      return 'detached-maintenance-continues';
    default:
      return 'retry-when-idle';
  }
}

function failureNext(
  code: CodeGraphStoreFailureCode,
  fallback: CodeGraphIndexCloseoutNext,
): CodeGraphIndexCloseoutNext {
  if (code === 'busy') return 'retry-when-idle';
  if (code === 'no-space') return 'free-disk-space';
  return fallback;
}

function compactionOutcome(summary: CodeGraphCompactionSummary) {
  return summary.action === 'deferred'
    ? {
        compaction: summary.action,
        compactionNext: 'retry-when-idle' as const,
        compactionReason: summary.reason ?? ('active-maintenance' as const),
        reclaimedBytes: summary.reclaimedBytes,
      }
    : {compaction: summary.action, reclaimedBytes: summary.reclaimedBytes};
}

/** Maps a compaction failure to a closed reason and next step. */
export function codeGraphIndexCloseoutCompactionFailure(error: unknown) {
  if (Schema.is(CodeGraphCompactionSpaceError)(error)) {
    return {
      compaction: 'failed' as const,
      compactionNext:
        error.volume === 'shared' && error.availableBytes >= error.databaseVolumeBytes
          ? ('rerun-graph-compact-with-temp-dir-on-another-volume' as const)
          : ('free-disk-space' as const),
      compactionReason: 'insufficient-disk-space' as const,
      compactionSpace: {
        availableBytes: error.availableBytes,
        databaseVolumeBytes: error.databaseVolumeBytes,
        directory: error.directory,
        requiredBytes: error.requiredBytes,
        temporaryVolumeBytes: error.temporaryVolumeBytes,
        volume: error.volume,
      } satisfies CodeGraphIndexCompactionSpace,
      reclaimedBytes: 0,
    };
  }
  const code = classifyCodeGraphStoreFailure('code graph compaction', error).code;
  return {
    compaction: 'failed' as const,
    compactionNext: failureNext(code, 'rerun-graph-compact'),
    compactionReason: code,
    reclaimedBytes: 0,
  };
}

/** Typed failures and defects become a value built from the cause; interruption still propagates. */
function recoverCauseExceptInterruption<B>(fallback: (cause: Cause.Cause<unknown>) => B) {
  return <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catchCauseIf(
        cause => !Cause.hasInterruptsOnly(cause),
        cause => Effect.succeed(fallback(cause)),
      ),
    );
}
