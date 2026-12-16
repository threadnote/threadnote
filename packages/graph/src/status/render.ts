import {Array as EffectArray} from 'effect';
import {Console, Effect} from 'effect';
import type {ObservedCodeGraphBuildStatus} from '../build_status.js';
import {codeGraphIndexCommand} from '../query/render.js';
import type {CodeGraphStatus} from '../types.js';

/** Print the index command when the selected graph is missing or stale. */
export function renderCodeGraphRefreshCommand(
  status: Pick<CodeGraphStatus, 'projectCoverage' | 'readySnapshot' | 'stale'>,
): Effect.Effect<void> {
  return status.readySnapshot !== undefined && !status.stale
    ? Effect.void
    : Console.log(`Run: ${codeGraphIndexCommand(status.projectCoverage?.project)}`);
}

export function renderCodeGraphReadySnapshotStatus(status: {
  readonly readySnapshot?: {
    readonly edgeCount: number;
    readonly fileCount: number;
    readonly id: string;
    readonly symbolCount: number;
  };
  readonly stale: boolean;
  readonly staleReason?: string;
}): Effect.Effect<void> {
  return status.readySnapshot
    ? Console.log(
        `Current-worktree ready snapshot: ${status.readySnapshot.id} · ${status.readySnapshot.fileCount} files · ` +
          `${status.readySnapshot.symbolCount} symbols · ${status.readySnapshot.edgeCount} edges · ` +
          `${status.stale ? `stale (${status.staleReason ?? 'unknown'})` : 'current'}`,
      )
    : Console.log('Current-worktree ready snapshot: none');
}

export function renderCodeGraphBuildCounters(status: ObservedCodeGraphBuildStatus): string | undefined {
  const counters = status.counters;
  const measured =
    counters.completed === undefined || counters.total === undefined
      ? undefined
      : `${counters.completed}/${counters.total} ${counters.unit ?? 'items'}`;
  const details = EffectArray.filter(
    [
      counters.accepted === undefined ? undefined : `${counters.accepted} accepted`,
      counters.reused === undefined ? undefined : `${counters.reused} reused`,
      counters.resolved === undefined ? undefined : `${counters.resolved} references linked`,
      counters.skipped === undefined ? undefined : `${counters.skipped} skipped`,
      counters.excluded === undefined ? undefined : `${counters.excluded} excluded`,
      counters.pagesCompleted === undefined ? undefined : `${counters.pagesCompleted} cleanup pages`,
      counters.rowsDeleted === undefined ? undefined : `${counters.rowsDeleted} rows reclaimed`,
      counters.symbols === undefined ? undefined : `${counters.symbols} symbols`,
      counters.edges === undefined ? undefined : `${counters.edges} edges`,
    ],
    (value): value is string => value !== undefined,
  );
  return (
    EffectArray.join(
      EffectArray.filter([measured, ...details], (value): value is string => value !== undefined),
      ' · ',
    ) || undefined
  );
}

/**
 * Names the build process only while it can still own the build. A finished,
 * failed, or abandoned build has no live owner, and a stale PID line would
 * send people looking for a process that already exited.
 */
export function renderCodeGraphBuildOwner(status: {
  readonly observation: {readonly heartbeatAgeMilliseconds: number; readonly liveness: string};
  readonly owner: {readonly processId: number; readonly runtimeVersion: string};
}): string | undefined {
  const liveness = status.observation.liveness;
  if (liveness !== 'active' && liveness !== 'stalled') return undefined;
  return (
    `Owner: PID ${status.owner.processId} · Bun ${status.owner.runtimeVersion} · ` +
    `heartbeat ${formatCodeGraphStatusDuration(status.observation.heartbeatAgeMilliseconds)} ago`
  );
}

export function formatCodeGraphStatusDuration(milliseconds: number): string {
  if (!Number.isFinite(milliseconds)) return 'unknown';
  const seconds = Math.max(0, Math.ceil(milliseconds / 1_000));
  if (seconds < 60) return `${seconds}s`;
  // Two units keep a phase time exact enough to compare: 137 s is "2m 17s", not "3m".
  if (seconds < 3_600) return seconds % 60 === 0 ? `${seconds / 60}m` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  const minutes = Math.floor(seconds / 60);
  return minutes % 60 === 0 ? `${minutes / 60}h` : `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function codeGraphEtaBasisLabel(
  basis: 'cached-fact-bytes' | 'extraction-work' | 'files' | 'final-fact-bytes' | 'source-bytes',
): string {
  switch (basis) {
    case 'cached-fact-bytes':
      return 'cached-fact bytes';
    case 'final-fact-bytes':
      return 'final attributed fact bytes';
    case 'source-bytes':
      return 'source bytes';
    case 'extraction-work':
      return 'class-weighted extraction work';
    case 'files':
      return 'files';
  }
}
