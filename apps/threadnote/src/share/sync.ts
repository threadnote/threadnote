import {Array as EffectArray} from 'effect';
import {Clock, Console, DateTime, Effect, FileSystem, Result} from 'effect';

import {withMemoryUriLocks} from '@threadnote/memory/lock';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {memoryIdentityLockKey} from '@threadnote/memory/identity-alias';
import {refreshRecallDerivedIndexesAfterCanonicalMutation} from '@threadnote/recall/mcp/refresh';
import {withUserGitEnvironment} from '../hook_git.js';
import {assertNoOpenGitOperation, mergeMemoryEdits, openRebaseSteps} from './note_merge.js';
import {notifySharePublished} from './publish_notification.js';
import {readShareReport, recordShareSyncNotices, replacedEdits, reportKey} from './sync_notices.js';

import type {ShareInitOptions, ShareRuntime, ShareSyncOptions, ShareTeamConfig} from '../types.js';

import {
  formatShellCommand,
  maybeRun,
  parseJsonConfigObject,
  readFileIfExists,
  requiredExecutable,
  runCommand,
} from '../utils.js';

import {
  backUpHandEdits,
  backUpRewrittenFile,
  assertSharedMemoryIdentityAvailable,
  conflictId,
  formatShareConflictNextSteps,
  isGitVersion,
  listShareConflicts,
  normalizePendingChange,
  teamsForShareQuery,
} from './conflicts.js';

import type {AutoShareState, ChangedFile, ResolvedTeam, ShareFetchReceipt, ShareUpdateStatus} from './core.js';

import {
  AUTO_SHARE_GIT_TIMEOUT_MILLISECONDS,
  DEFAULT_GIT_REMOTE_NAME,
  NATIVE_RESOURCE_BACKEND,
  SHARED_BACKGROUND_FETCH_INTERVAL_MILLISECONDS,
  SHARE_FETCH_RECEIPT_VERSION,
  SHARE_FETCH_WARNING_MAXIMUM_LENGTH,
  SHAREABLE_ARTIFACT_DIR,
  ShareOperationError,
  assertSafeShareRelativePath,
  autoShareState,
  countManagedMemoryFieldsTrailers,
  ensureSharedDirectoryChain,
  ensureSharedGitignore,
  NEW_SHARED_GITIGNORE,
  isShareFile,
  shownPath,
  shownText,
  isSharedArtifactUri,
  loadPendingReindexes,
  pathJoin,
  pathRelative,
  pathSeparator,
  readSharedInboundFileContent,
  assertTeamCloneInHome,
  readTeamsFile,
  removeMemoryUri,
  resolveTeam,
  resourceExistsStrict,
  resourceStoreLocation,
  rm,
  sharedMemoryIdentityConflict,
  shareTeamAccess,
  sharedMemoryContentsEquivalent,
  verifySharedMemoryContentUnchanged,
  verifySharedMemoryIdentityContinuity,
  walkMemoryFiles,
  workfileToResourceUri,
  writeMemoryFileChecked,
  writePendingReindexes,
  withoutUrlCredentials,
  writeShareStateFile,
  isShareableMemoryPath,
} from './core.js';

import {
  gitFileContent,
  gitOutput,
  gitRequired,
  hasUncommittedChanges,
  isShareGitOperationInProgress,
  mergeChanges,
  restoreTrackedSharedChanges,
  stageShareableChanges,
} from './git.js';
import {convertLineEndings, refreshOldClone} from './line_endings.js';
import type {SharePurgeTombstone} from './purge_tombstone.js';
import {removePurgedLeftovers} from './purged_leftovers.js';
import {
  assertNoConflictMarkers,
  assertRemoteBranch,
  assertShareRemote,
  assertShareRemoteUnchanged,
  keptWork,
  leasedPush,
  openShareClone,
  SHARE_FETCH,
  type ShareClone,
  shareBranches,
  sharePushArguments,
} from './remote_positions.js';
import {
  changesAtHead,
  inspectShareHistory,
  isPurgeRewrite,
  markPurgedShareChanges,
  prepareShareReplay,
  purgedVersionsOf,
  removeOldShareHistory,
  restoreSharePurgeTombstones,
  type ShareHistory,
} from './rewritten_history.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';
import {parseResourceId} from '@threadnote/store/resource-id';
import {ResourceStore} from '@threadnote/store/resource-store';

export const refreshSharedReposInBackground = Effect.fn('share.refreshSharedReposInBackground')(function* (
  config: ShareRuntime,
  force: boolean,
) {
  return yield* refreshShareUpdateState(config, {force});
});

interface ShareReadSyncOptions {
  /** Asks the remote also when a check in the last minutes, of this or another process, has an answer. */
  readonly alwaysFetch?: boolean;
}

export const syncSharedReposBeforeAgentRead = Effect.fn('share.syncSharedReposBeforeAgentRead')(function* (
  config: ShareRuntime,
  teamSelector?: string | readonly string[],
  options: ShareReadSyncOptions = {},
) {
  // A hook can start the process that does this sync.
  return yield* withUserGitEnvironment(syncSharedRepos(config, teamSelector, options));
});

const syncSharedRepos = Effect.fn('share.syncSharedRepos')(function* (
  config: ShareRuntime,
  teamSelector: string | readonly string[] | undefined,
  options: ShareReadSyncOptions,
) {
  const selectedTeams =
    teamSelector === undefined ? undefined : new Set(typeof teamSelector === 'string' ? [teamSelector] : teamSelector);
  const state = autoShareState(config);
  return yield* enqueueShareOperation(
    state,
    Effect.fn('share.callback')(function* () {
      yield* loadPendingReindexes(config, state);
      const checked = yield* refreshShareUpdateStateLocked(config, state, {
        ...options,
        force: false,
        teams: selectedTeams,
      });
      const warnings = EffectArray.flatMap(checked, status => (status.warning ? [status.warning] : []));
      const notices = new Map(EffectArray.map(checked, status => [status.team, status.warning] as const));
      const syncTeams = new Set(
        EffectArray.filter(
          [...state.behindTeams, ...state.pendingReindexes.keys()],
          team => !selectedTeams || selectedTeams.has(team),
        ),
      );
      // After a failed fetch, a sync of the local commits is no answer of the remote.
      const unanswered = new Set(
        options.alwaysFetch === true
          ? EffectArray.flatMap(checked, status => (status.warning ? [status.team] : []))
          : [],
      );
      const syncedTeams: string[] = [];
      const remainingBehind = new Set(state.behindTeams);
      for (const team of syncTeams) {
        const syncResult = yield* Effect.result(runShareSyncQuiet(config, state, {team}));
        if (Result.isSuccess(syncResult)) {
          warnings.push(...syncResult.success.warnings);
          // The last line of a sync that stopped is the reason.
          const notice = syncResult.success.synced
            ? pendingMemoryIngestWarnings(state, team)[0]
            : syncResult.success.warnings.at(-1);
          notices.set(team, notice ?? notices.get(team));
          const found = EffectArray.map(syncResult.success.leftovers ?? [], withoutUrlCredentials);
          if (found.length > 0) {
            // A sync names each copy only once, so the notice keeps the earlier ones.
            const earlier = yield* readShareReport(config, team, 'leftovers');
            notices.set(reportKey(team, 'leftovers'), EffectArray.join(new Set([...earlier, ...found]), '\n'));
          }
          if (syncResult.success.synced) {
            if (remainingBehind.has(team) && !unanswered.has(team)) yield* recordShareTeamSynced(config, team);
            remainingBehind.delete(team);
            syncedTeams.push(team);
          }
        } else {
          const err = syncResult.failure;
          const failure = `Auto-sync for shared team "${team}" failed: ${err instanceof Error ? err.message : String(err)}`;
          warnings.push(failure);
          notices.set(team, boundedShareFetchWarning(failure));
        }
      }
      yield* recordShareSyncNotices(config, notices);
      state.behindTeams = remainingBehind;
      return {syncedTeams, warnings};
    }),
  );
});

const refreshShareUpdateState = Effect.fn('share.refreshShareUpdateState')(function* (
  config: ShareRuntime,
  options: {readonly force: boolean},
) {
  const state = autoShareState(config);
  const statuses = yield* enqueueShareOperation(
    state,
    Effect.fn('share.callback')(function* () {
      return yield* refreshShareUpdateStateLocked(config, state, options);
    }),
  );
  for (const {warning} of statuses) {
    if (warning) yield* Console.error(warning);
  }
});

const refreshShareUpdateStateLocked = Effect.fn('share.refreshShareUpdateStateLocked')(function* (
  config: ShareRuntime,
  state: AutoShareState,
  options: ShareReadSyncOptions & {readonly force: boolean; readonly teams?: ReadonlySet<string>},
) {
  const now = yield* Clock.currentTimeMillis;
  const teamsFile = yield* readTeamsFile(config);
  const configuredTeams = EffectArray.filter(
    EffectRecord.keys(teamsFile.teams),
    team => !options.teams || options.teams.has(team),
  );
  const teamsToCheck = new Set(
    EffectArray.filter(
      configuredTeams,
      team =>
        options.force ||
        options.alwaysFetch === true ||
        state.forceNextCheck ||
        now - (state.checkedAtByTeam.get(team) ?? 0) >= SHARED_BACKGROUND_FETCH_INTERVAL_MILLISECONDS,
    ),
  );
  if (teamsToCheck.size === 0) {
    return [];
  }
  if (options.alwaysFetch !== true) state.forceNextCheck = false;
  return yield* Effect.gen(function* () {
    const statuses = yield* fetchShareUpdateStatuses(config, teamsToCheck, options);
    const nextBehindTeams = new Set(state.behindTeams);
    for (const status of statuses) {
      if (status.behind > 0) {
        nextBehindTeams.add(status.team);
      } else if (!status.warning) {
        nextBehindTeams.delete(status.team);
      }
    }
    state.behindTeams = nextBehindTeams;
    return statuses;
  }).pipe(
    Effect.ensuring(
      Effect.gen(function* () {
        const checkedAt = yield* Clock.currentTimeMillis;
        for (const team of teamsToCheck) state.checkedAtByTeam.set(team, checkedAt);
      }),
    ),
  );
});

function enqueueShareOperation<A, E, R>(
  _state: AutoShareState,
  action: () => Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R> {
  return action();
}

const localCommitsWarning = (name: string, config: ShareTeamConfig) =>
  shareTeamAccess(config) === 'read-only'
    ? `Shared team "${name}" is read-only and has local commits ahead of upstream; skipped automatic sync. Run \`threadnote share sync --team ${name}\` to see what to do.`
    : `Shared team "${name}" has local commits ahead of upstream; skipped automatic sync. Run \`threadnote share sync --team ${name}\` to publish or reconcile them.`;

const fetchShareUpdateStatuses = Effect.fn('share.fetchShareUpdateStatuses')(function* (
  config: ShareRuntime,
  selectedTeams: ReadonlySet<string>,
  options: ShareReadSyncOptions,
) {
  const teamsFile = yield* readTeamsFile(config);
  const teams = EffectArray.filter(EffectRecord.toEntries(teamsFile.teams), ([name]) => selectedTeams.has(name));
  if (teams.length === 0) {
    return [];
  }
  let git: string | undefined;
  const statuses: ShareUpdateStatus[] = [];
  for (const [name, team] of teams) {
    const receipt = options.alwaysFetch === true ? undefined : yield* readFreshShareFetchReceipt(config, name, team);
    if (receipt) {
      statuses.push({
        behind: receipt.behind,
        team: name,
        ...(receipt.warning ? {warning: receipt.warning} : {}),
      });
      continue;
    }
    git ??= yield* requiredExecutable('git');
    const fetchArguments = ['-C', team.worktree, ...SHARE_FETCH];
    const gitPath = git;
    const readPosition = Effect.map(
      gitOutput(
        team.worktree,
        ['rev-list', '--left-right', '--count', 'HEAD...@{u}'],
        false,
        AUTO_SHARE_GIT_TIMEOUT_MILLISECONDS,
      ),
      counts => {
        if (counts === undefined) return undefined;
        const [ahead, behind] = EffectArray.map(EffectString.split(/\s+/u)(counts), Number);
        return {ahead: ahead || 0, behind: behind || 0};
      },
    );
    const fetchResult = yield* assertShareRemoteUnchanged({name, worktree: team.worktree}, team.remote).pipe(
      Effect.andThen(
        runCommand(gitPath, fetchArguments, {allowFailure: true, timeoutMs: AUTO_SHARE_GIT_TIMEOUT_MILLISECONDS}),
      ),
      // A read must not fail because of it.
      Effect.catch(error =>
        Effect.succeed({exitCode: 1, stderr: error instanceof Error ? error.message : String(error), stdout: ''}),
      ),
    );
    if (fetchResult.exitCode !== 0) {
      const warning = boundedShareFetchWarning(
        `Auto-sync check for shared team "${name}" failed: ${
          Effect2.pipe(fetchResult.stderr, EffectString.trim) ||
          Effect2.pipe(fetchResult.stdout, EffectString.trim) ||
          'unknown git fetch error'
        }`,
      );
      // An earlier check can have fetched commits that wait for a sync, and that sync needs no network.
      const fetched = options.alwaysFetch === true ? yield* readPosition : undefined;
      const receipt = options.alwaysFetch === true ? yield* readFreshShareFetchReceipt(config, name, team) : undefined;
      if (receipt?.succeeded !== true)
        yield* persistShareFetchReceipt(config, {
          behind: 0,
          checkedAt: yield* Clock.currentTimeMillis,
          remote: team.remote,
          succeeded: false,
          team: name,
          version: SHARE_FETCH_RECEIPT_VERSION,
          warning,
          worktree: team.worktree,
        });
      statuses.push({behind: fetched?.behind ?? 0, team: name, warning});
      continue;
    }
    const position = yield* readPosition;
    if (position === undefined) {
      const warning = (yield* isShareGitOperationInProgress(git, team.worktree))
        ? openGitOperationWarning(name)
        : `Auto-sync check for shared team "${name}" failed: could not read upstream behind count.`;
      yield* persistShareFetchReceipt(config, {
        behind: 0,
        checkedAt: yield* Clock.currentTimeMillis,
        remote: team.remote,
        succeeded: false,
        team: name,
        version: SHARE_FETCH_RECEIPT_VERSION,
        warning,
        worktree: team.worktree,
      });
      statuses.push({behind: 0, team: name, warning});
      continue;
    }
    const {ahead, behind} = position;
    // A sync runs only for a team that is behind, so without this nobody sees that a commit waits.
    const waiting = ahead > 0 && behind === 0 ? {warning: localCommitsWarning(name, team)} : {};
    yield* persistShareFetchReceipt(config, {
      behind,
      checkedAt: yield* Clock.currentTimeMillis,
      remote: team.remote,
      succeeded: true,
      team: name,
      version: SHARE_FETCH_RECEIPT_VERSION,
      ...waiting,
      worktree: team.worktree,
    });
    statuses.push({behind, team: name, ...waiting});
  }
  return statuses;
});

const shareFetchReceiptPath = Effect.fn('share.fetchReceiptPath')(function* (config: ShareRuntime, team: string) {
  return yield* pathJoin(config.agentContextHome, 'share', 'fetch-receipts', `${team}.json`);
});

const readFreshShareFetchReceipt = Effect.fn('share.readFreshFetchReceipt')(function* (
  config: ShareRuntime,
  teamName: string,
  team: ShareTeamConfig,
) {
  const raw = yield* readFileIfExists(yield* shareFetchReceiptPath(config, teamName));
  if (!raw) return undefined;
  return parseFreshShareFetchReceipt(raw, teamName, team, yield* Clock.currentTimeMillis);
});

const persistShareFetchReceipt = Effect.fn('share.persistFetchReceipt')(function* (
  config: ShareRuntime,
  receipt: ShareFetchReceipt,
) {
  yield* writeShareStateFile(yield* shareFetchReceiptPath(config, receipt.team), receipt).pipe(
    Effect.catch(error =>
      Console.error(
        `Could not persist the shared fetch receipt for team "${receipt.team}"; another process may fetch again: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ),
    ),
  );
});

const recordShareTeamSynced = Effect.fn('share.recordTeamSynced')(function* (config: ShareRuntime, teamName: string) {
  const team = yield* resolveTeam(config, teamName);
  yield* persistShareFetchReceipt(config, {
    behind: 0,
    checkedAt: yield* Clock.currentTimeMillis,
    remote: team.config.remote,
    succeeded: true,
    team: team.name,
    version: SHARE_FETCH_RECEIPT_VERSION,
    worktree: team.config.worktree,
  });
});

function parseFreshShareFetchReceipt(
  raw: string,
  teamName: string,
  team: ShareTeamConfig,
  now: number,
): ShareFetchReceipt | undefined {
  const parsed = parseJsonConfigObject(raw);
  if (
    !parsed ||
    parsed.version !== SHARE_FETCH_RECEIPT_VERSION ||
    parsed.team !== teamName ||
    parsed.remote !== team.remote ||
    parsed.worktree !== team.worktree ||
    typeof parsed.behind !== 'number' ||
    !Number.isSafeInteger(parsed.behind) ||
    parsed.behind < 0 ||
    typeof parsed.checkedAt !== 'number' ||
    !Number.isSafeInteger(parsed.checkedAt) ||
    parsed.checkedAt <= 0 ||
    parsed.checkedAt > now ||
    now - parsed.checkedAt >= SHARED_BACKGROUND_FETCH_INTERVAL_MILLISECONDS ||
    typeof parsed.succeeded !== 'boolean' ||
    (parsed.succeeded === false && typeof parsed.warning !== 'string')
  ) {
    return undefined;
  }
  return {
    behind: parsed.behind,
    checkedAt: parsed.checkedAt,
    remote: parsed.remote,
    succeeded: parsed.succeeded,
    team: parsed.team,
    version: parsed.version,
    ...(typeof parsed.warning === 'string' ? {warning: boundedShareFetchWarning(parsed.warning)} : {}),
    worktree: parsed.worktree,
  };
}

function boundedShareFetchWarning(message: string): string {
  const warning = withoutUrlCredentials(message);
  return warning.length <= SHARE_FETCH_WARNING_MAXIMUM_LENGTH
    ? warning
    : `${Effect2.pipe(warning, EffectString.slice(0, SHARE_FETCH_WARNING_MAXIMUM_LENGTH - 1))}…`;
}

/** Returns the files of the named team whose local change this sync dropped; without a team, it names none. */
export const runShareSync = Effect.fn('share.runShareSync')(function* (
  config: ShareRuntime,
  options: ShareSyncOptions,
) {
  const teams = yield* teamsForShareQuery(config, options.team);

  if (options.team) {
    const team = teams[0];
    if (!team) {
      return yield* ShareOperationError.make({
        message: 'No shared teams configured. Run: threadnote share init <remote-url>',
      });
    }
    return yield* runShareSyncForTeam(config, team, options);
  }

  const failures: string[] = [];
  for (const [index, team] of teams.entries()) {
    if (teams.length > 1) {
      yield* Console.log(`Syncing shared team "${team.name}" (${index + 1}/${teams.length})...`);
    }
    const syncResult = yield* Effect.result(runShareSyncForTeam(config, team, options));
    if (Result.isFailure(syncResult)) {
      const error = syncResult.failure;
      failures.push(`${team.name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (failures.length > 0) {
    return yield* ShareOperationError.make({
      message: EffectArray.join(
        [
          `share sync failed for ${failures.length} shared team(s):`,
          ...EffectArray.map(failures, failure => `- ${failure}`),
        ],
        '\n',
      ),
    });
  }
  return [];
});

/** Checks out the share branch in a clone without a commit, when the remote has that branch now. */
const takeFirstShareCommits = Effect.fn('share.takeFirstCommits')(function* (git: string, worktree: string) {
  yield* runCommand(git, ['-C', worktree, ...SHARE_FETCH]);
  const upstream = yield* gitRequired(worktree, ['rev-parse', '--verify', '--quiet', '@{u}'], {accepted: [1, 128]});
  if (upstream === '') return;
  const gitignore = yield* pathJoin(worktree, '.gitignore');
  if ((yield* readFileIfExists(gitignore)) === NEW_SHARED_GITIGNORE) {
    yield* gitRequired(worktree, ['rm', '--cached', '--force', '--quiet', '--ignore-unmatch', '--', '.gitignore']);
    yield* rm(gitignore);
  }
  yield* gitRequired(worktree, ['merge', '--ff-only', '--quiet', '@{u}']);
});

const runShareSyncForTeam = Effect.fn('share.runShareSyncForTeam')(function* (
  config: ShareRuntime,
  team: ResolvedTeam,
  options: ShareSyncOptions,
) {
  yield* assertTeamCloneInHome(config, team);
  const dryRun = options.dryRun === true;
  const git = yield* requiredExecutable('git');
  const worktree = team.config.worktree;
  const readOnly = shareTeamAccess(team.config) === 'read-only';
  // Include this sync's auto-commit in the ingest diff, even when fetch/rebase
  // brings no upstream changes. Pending failures still use the same replay path.
  const headCommit = Effect.map(
    gitRequired(worktree, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], {accepted: [1]}),
    EffectString.trim,
  );
  let beforeRev = dryRun ? '' : yield* headCommit;
  // A clone of a remote that was empty has no commit yet, when Git could not make the first one.
  const isNew = !dryRun && beforeRev === '';
  let oldLineEndings = false;

  if (!dryRun) {
    yield* assertShareRemote({name: team.name, worktree}, team.config.remote);
    oldLineEndings = yield* refreshOldClone(worktree);
    if (isNew) {
      yield* takeFirstShareCommits(git, worktree);
      beforeRev = yield* headCommit;
      if (beforeRev === '' && readOnly) {
        yield* Console.log(`The branch of shared team "${team.name}" has no commit yet, so there is nothing to sync.`);
        return [];
      }
    }
    yield* restoreSharePurgeTombstones(worktree);
  }
  if (!dryRun && !readOnly) {
    // Don't push here — sync's final push step (below) will deliver any
    // .gitignore housekeeping commit, avoiding a double-push round trip.
    yield* ensureSharedGitignore(worktree, git);
  }

  if (yield* hasUncommittedChanges(worktree)) {
    if (readOnly) {
      return yield* ShareOperationError.make({
        message: `Shared team "${team.name}" is read-only and has local worktree changes. Discard or move them before syncing; Threadnote will not auto-commit read-only teams.`,
      });
    }
    // A commit here would take the conflict markers of the files as their content.
    if (!dryRun) yield* assertNoOpenGitOperation(worktree, team.name);
    if (options.autoCommit === false) {
      return yield* ShareOperationError.make({
        message: `Worktree ${worktree} has uncommitted changes. Commit them yourself, or run \`threadnote share sync --team ${team.name}\` without --no-auto-commit.`,
      });
    }
    const message = options.message ?? `share: sync ${DateTime.formatIso(yield* DateTime.now)}`;
    yield* stageShareableChanges(dryRun, git, worktree);
    const commitResult = yield* maybeRun(dryRun, git, ['-C', worktree, 'commit', '-m', message], {allowFailure: true});
    if (!dryRun && commitResult && commitResult.exitCode !== 0) {
      if (yield* hasUncommittedChanges(worktree)) {
        return yield* ShareOperationError.make({
          message: `Worktree ${worktree} has uncommitted changes that Threadnote did not auto-commit. Commit, remove, or ignore the remaining files, then rerun \`threadnote share sync\`.\nGit said: ${
            Effect2.pipe(commitResult.stderr, EffectString.trim) ||
            Effect2.pipe(commitResult.stdout, EffectString.trim) ||
            'unknown git commit error'
          }`,
        });
      }
      return yield* ShareOperationError.make({
        message: `Could not auto-commit share worktree changes in ${worktree}: ${
          Effect2.pipe(commitResult.stderr, EffectString.trim) ||
          Effect2.pipe(commitResult.stdout, EffectString.trim) ||
          'unknown git commit error'
        }`,
      });
    }
    if (!dryRun && (yield* hasUncommittedChanges(worktree))) {
      return yield* ShareOperationError.make({
        message: `Worktree ${worktree} still has uncommitted changes after staging Threadnote shareable files. Commit, remove, or ignore the remaining files, then rerun \`threadnote share sync\`.`,
      });
    }
  }
  if (oldLineEndings) yield* convertLineEndings(config, team.config);

  if (isNew && beforeRev === '') beforeRev = yield* headCommit;

  const fetch = maybeRun(dryRun, git, ['-C', worktree, ...SHARE_FETCH]);
  const state = autoShareState(config);
  const prepare = Effect.gen(function* () {
    const clone = yield* openShareClone(worktree);
    const before = yield* shareBranches(clone);
    yield* fetch;
    if (isNew && options.push !== false && (yield* shareBranches(clone)).tracking.length === 0)
      yield* runCommand(git, ['-C', worktree, ...(yield* sharePushArguments(worktree))]);
    else yield* assertRemoteBranch(clone, team.name, before);
    const history = yield* inspectShareHistory(clone, before.tip);
    if (history === undefined) {
      return yield* ShareOperationError.make({
        message: `Shared team "${team.name}" has no upstream branch in ${worktree}, so it cannot sync. Finish any Git operation there, or set the upstream branch, then re-run \`threadnote share sync\`.`,
      });
    }
    if (readOnly && history.unpushed > 0) {
      return yield* ShareOperationError.make({
        message: `Shared team "${team.name}" is read-only but has local commits ahead of upstream. Copy the changes that you made to a writable clone before syncing. Do not push the commits of this clone: they can hold a memory that was purged.`,
      });
    }
    const replay = yield* prepareShareSync(config, team, clone, state, history, {
      acceptRewrite: options.acceptRewrite === true,
      beforeRev,
      report: line => Console.warn(`share sync: ${line}`),
      ...(options.message === undefined ? {} : {message: options.message}),
    });
    // The rebase would keep them, and the push would send them to the team.
    if (history.unpushed > 0) yield* assertNoConflictMarkers(worktree, history.base ?? history.upstream);
    return {...replay, clone, history};
  });
  const prepared = dryRun ? yield* Effect.as(fetch, undefined) : yield* prepare;
  const pullResult =
    prepared === undefined || prepared.history.head === prepared.history.upstream
      ? undefined
      : yield* runCommand(git, ['-C', worktree, 'rebase', '--merge', ...prepared.rebase], {allowFailure: true});
  if (dryRun) {
    yield* Console.log(`Would run: ${formatShellCommand(git, ['-C', worktree, 'rebase', '@{u}'])}`);
  } else if (
    prepared !== undefined &&
    pullResult &&
    pullResult.exitCode !== 0 &&
    // An error in the merge leaves the conflict to a person.
    !(yield* mergeMemoryEdits(prepared.clone).pipe(Effect.orElseSucceed(() => false)))
  ) {
    yield* keepPendingChanges(config, team.name, state, prepared.changes);
    // Detect mid-rebase state via Git-resolved filesystem markers rather than
    // parsing localized human-readable output.
    if (yield* isShareGitOperationInProgress(git, worktree)) {
      return yield* ShareOperationError.make({
        message: `Git reported conflicts in ${worktree}, and the rebase is open.\n${yield* openRebaseSteps(worktree, team.name)}`,
      });
    }
    return yield* ShareOperationError.make({
      message: `git rebase @{u} failed in ${worktree}: ${Effect2.pipe(pullResult.stderr, EffectString.trim) || Effect2.pipe(pullResult.stdout, EffectString.trim) || 'unknown error'}`,
    });
  }

  if (prepared !== undefined) {
    const missing = yield* sharedWorktreeChanges(config, team.config, true);
    const combined = mergeChanges(missing, prepared.changes);
    const result = yield* applyAndPersistChanges(config, team.config, state, combined, {
      atHead: new Set(EffectArray.map(missing, change => change.relativePath)),
    });
    for (const line of yield* removeShareLeftovers(config, team, prepared.clone, prepared.tombstones, result.failed))
      yield* Console.warn(`share sync: ${line}`);
    if (combined.length === 0) {
      yield* Console.log('No upstream changes to reindex.');
    } else {
      const succeeded = combined.length - result.failed.length;
      yield* Console.log(`Reindexed ${succeeded} file change(s) into native canonical store.`);
      for (const warning of result.warnings) yield* Console.warn(warning);
      if (result.failed.length > 0) {
        yield* Console.warn(
          `share sync: ${result.failed.length} file(s) could not be ingested on this run; they are persisted and will be retried on the next sync or agent recall/read.`,
        );
        const conflicts = yield* listShareConflicts(config, {team: team.name});
        yield* Console.warn(formatShareConflictNextSteps(team.name, conflicts));
      }
    }
  }

  if (readOnly) {
    yield* Console.log(`Read-only shared team "${team.name}": push disabled.`);
  } else if (options.push !== false) {
    // After the rebase, HEAD contains the remote position, and without unpushed commits it is that position.
    const pushResult =
      prepared === undefined || prepared.history.unpushed === 0
        ? undefined
        : yield* runCommand(
            git,
            ['-C', worktree, ...leasedPush(prepared.history.remoteBranch, prepared.history.upstream)],
            {allowFailure: true},
          );
    if (dryRun) {
      yield* Console.log(`Would run: ${formatShellCommand(git, ['-C', worktree, 'push', DEFAULT_GIT_REMOTE_NAME])}`);
    } else if (pushResult && pushResult.exitCode !== 0) {
      return yield* ShareOperationError.make({
        message: `git push failed in ${worktree}: ${Effect2.pipe(pushResult.stderr, EffectString.trim) || Effect2.pipe(pushResult.stdout, EffectString.trim) || 'unknown error'}\n${keptWork(worktree)}`,
      });
    } else yield* notifySharePublished(team.name);
  }
  if (!dryRun) {
    // It can still have the warning of an earlier check. The next automatic sync fetches again.
    yield* rm(yield* shareFetchReceiptPath(config, team.name), {force: true}).pipe(Effect.ignore);
    for (const line of yield* readShareReport(config, team.name, 'leftovers'))
      yield* Console.warn(`share sync: an earlier automatic sync reported: ${line}`);
    for (const folder of yield* readShareReport(config, team.name, 'replaced'))
      yield* Console.warn(`share sync: ${replacedEdits(folder)}`);
    yield* recordShareSyncNotices(
      config,
      new Map([
        [team.name, pendingMemoryIngestWarnings(state, team.name)[0]],
        [reportKey(team.name, 'leftovers'), undefined],
        [reportKey(team.name, 'replaced'), undefined],
      ]),
    );
  }
  return prepared?.dropped ?? [];
});

/**
 * Keeps the changes of a rebase that stopped. When the user ends it, the branch has them already, so the next sync does
 * not list them again, and the store would keep the old versions.
 */
const keepPendingChanges = (
  config: ShareRuntime,
  team: string,
  state: AutoShareState,
  changes: readonly ChangedFile[],
) =>
  Effect.suspend(() => {
    if (changes.length === 0) return Effect.void;
    state.pendingReindexes.set(team, changes);
    return writePendingReindexes(config, state);
  });

/**
 * After a fetch: prepares the branch for the rebase and lists what the store must apply after it, with the changes that
 * were already pending. The list is persisted before the branch moves when a purge or an old history is involved.
 */
const prepareShareSync = Effect.fn('share.prepareSync')(function* (
  config: ShareRuntime,
  team: ResolvedTeam,
  clone: ShareClone,
  state: AutoShareState,
  history: ShareHistory,
  options: {
    readonly acceptRewrite: boolean;
    readonly beforeRev: string;
    readonly message?: string;
    readonly report: (line: string) => Effect.Effect<void>;
  },
) {
  yield* loadPendingReindexes(config, state);
  const pending = state.pendingReindexes.get(team.name) ?? [];
  const prepared = yield* prepareShareReplay(
    {clone, name: team.name, readOnly: shareTeamAccess(team.config) === 'read-only'},
    history,
    {
      acceptRewrite: options.acceptRewrite,
      beforeRev: options.beforeRev,
      message: options.message ?? `share: sync ${DateTime.formatIso(yield* DateTime.now)}`,
      backUp: (relativePath, content) => backUpRewrittenFile(config, team.name, relativePath, content),
      persist: changes => keepPendingChanges(config, team.name, state, mergeChanges(pending, changes)),
      report: options.report,
    },
  );
  // A pending change can start from a purged version too.
  const changes = yield* markPurgedShareChanges(
    clone.worktree,
    purgedVersionsOf(prepared.tombstones),
    mergeChanges(pending, prepared.changes),
  );
  return {...prepared, changes, clone};
});

/** After the ingest: removes what is left of an old history and of the purged memories. Returns the lines to report. */
const removeShareLeftovers = Effect.fn('share.removeLeftovers')(function* (
  config: ShareRuntime,
  team: ResolvedTeam,
  clone: ShareClone,
  tombstones: readonly SharePurgeTombstone[],
  failed: readonly ChangedFile[],
) {
  return [
    ...(yield* removeOldShareHistory({clone, name: team.name})),
    ...(yield* removePurgedLeftovers(config, team, clone, tombstones, failed)),
  ];
});

const openGitOperationWarning = (team: string) =>
  `Shared team "${team}" has a Git operation already in progress; automatic sync left its index and worktree untouched. Finish or abort the operation, then run \`threadnote share sync --team ${team}\`.`;

const runShareSyncQuiet = Effect.fn('share.runShareSyncQuiet')(function* (
  config: ShareRuntime,
  state: AutoShareState,
  options: {readonly team: string},
) {
  const team = yield* resolveTeam(config, options.team);
  const git = yield* requiredExecutable('git');
  const worktree = team.config.worktree;

  if (yield* isShareGitOperationInProgress(git, worktree)) {
    return {
      synced: false,
      // Not the pending changes: they can be those of the stopped rebase, which are no conflicts to resolve in the store.
      warnings: [openGitOperationWarning(team.name)],
    };
  }

  yield* assertShareRemoteUnchanged({name: team.name, worktree}, team.config.remote);
  const oldLineEndings = yield* refreshOldClone(worktree);
  const clone = yield* openShareClone(worktree);
  const history = yield* inspectShareHistory(clone);
  if (history === undefined) {
    return {
      synced: false,
      warnings: [
        ...pendingMemoryIngestWarnings(state, team.name),
        `Shared team "${team.name}" upstream status is unknown; skipped automatic sync. Run \`threadnote share sync --team ${team.name}\` to inspect and resolve it.`,
      ],
    };
  }
  if (history.unpushed > 0) {
    return {
      synced: false,
      warnings: [...pendingMemoryIngestWarnings(state, team.name), localCommitsWarning(team.name, team.config)],
    };
  }

  if (history.rewritten && !(yield* isPurgeRewrite(worktree, history))) {
    return {
      synced: false,
      warnings: [
        ...pendingMemoryIngestWarnings(state, team.name),
        `The remote history of shared team "${team.name}" was rewritten, but it has no new purge record, so the rewrite can be a mistake; skipped automatic sync and changed nothing. Run \`threadnote share sync --team ${team.name}\` to see what the new history does not have.`,
      ],
    };
  }
  yield* restoreSharePurgeTombstones(worktree);
  // The next step takes tracked files back from HEAD, and after a rewrite nothing else keeps their content.
  if (history.rewritten && (yield* hasUncommittedChanges(worktree))) {
    return {
      synced: false,
      warnings: [
        ...pendingMemoryIngestWarnings(state, team.name),
        `The remote history of shared team "${team.name}" was rewritten, for example to purge a memory, and the worktree has uncommitted changes; skipped automatic sync. Run \`threadnote share sync --team ${team.name}\` to keep them.`,
      ],
    };
  }
  let copies: string | undefined;
  const restoredPaths = yield* restoreTrackedSharedChanges(git, worktree, files =>
    Effect.map(backUpHandEdits(config, team, files), folder => {
      copies = folder;
    }),
  );
  const restoreWarnings =
    restoredPaths.length > 0
      ? [
          `Shared team "${team.name}" restored ${restoredPaths.length} tracked shared file change(s) from git before automatic sync because the remote is authoritative.${copies === undefined ? '' : ` Copies of the edits: ${copies}.`}`,
        ]
      : [];
  if (yield* hasUncommittedChanges(worktree)) {
    return {
      synced: false,
      warnings: [
        ...pendingMemoryIngestWarnings(state, team.name),
        ...restoreWarnings,
        `Shared team "${team.name}" still has untracked or unmanaged changes; Threadnote left them untouched and skipped automatic sync. Run \`threadnote share sync --team ${team.name}\` to inspect and resolve them.`,
      ],
    };
  }

  if (oldLineEndings) yield* convertLineEndings(config, team.config);
  const rewriteWarnings: string[] = [];
  const prepared = yield* prepareShareSync(config, team, clone, state, history, {
    acceptRewrite: false,
    beforeRev: history.head,
    report: line => Effect.sync(() => rewriteWarnings.push(line)),
  });
  const pullResult = yield* runCommand(git, ['-C', worktree, 'rebase', ...prepared.rebase], {allowFailure: true});
  if (pullResult.exitCode !== 0) {
    if (yield* isShareGitOperationInProgress(git, worktree)) {
      return yield* ShareOperationError.make({
        message: `Automatic share sync hit git conflicts in ${worktree}. Resolve them in-place, run \`git -C ${worktree} rebase --continue\` (or --abort), then rerun recall/read.`,
      });
    }
    return yield* ShareOperationError.make({
      message: `Automatic share sync failed in ${worktree}: ${Effect2.pipe(pullResult.stderr, EffectString.trim) || Effect2.pipe(pullResult.stdout, EffectString.trim) || 'unknown error'}`,
    });
  }
  const result = yield* applyAndPersistChanges(config, team.config, state, prepared.changes, {
    atHead: new Set(),
    quiet: true,
  });
  const cleanupWarnings = yield* removeShareLeftovers(config, team, clone, prepared.tombstones, result.failed);
  return {
    leftovers: cleanupWarnings,
    synced: true,
    warnings: [
      ...restoreWarnings,
      ...rewriteWarnings,
      ...result.warnings,
      ...cleanupWarnings,
      ...pendingMemoryIngestWarnings(state, team.name, true),
    ],
  };
});

function pendingMemoryIngestWarnings(
  state: AutoShareState,
  teamName: string,
  continuedForOtherChanges = false,
): readonly string[] {
  const count = state.pendingReindexes.get(teamName)?.length ?? 0;
  if (count === 0) {
    return [];
  }
  return [
    `Shared team "${teamName}" has ${count} pending shared memory ingest failure(s).${continuedForOtherChanges ? ' Automatic sync continued for other remote changes.' : ''} Run \`threadnote share conflicts --team ${teamName}\` to inspect them.`,
  ];
}

// applyChangesToCanonicalStore only reflects changes to files under shareable
// top-level directories. For renames that cross those directories
// (e.g., handoffs/x.md -> durable/y.md), listChangedFiles emits a
// 'removed' for the old path and an 'added' for the new path; both are
// processed independently here. The 'removed' entry for a non-shareable path
// is filtered out by the firstSegment check, which is the desired outcome
// because non-shareable files are never reflected into the shared subtree.
//
// Per-change failures are non-fatal: we log a warning and continue with the
// other changes, returning the failed list so the caller can re-persist them
// to pendingReindexes for the next sync attempt. A single stuck URI (e.g.,
// a per-resource lock being held longer than our retry window) must not
// cause a whole sync to lose all the other files it could have applied.
const applyChangesToCanonicalStore = Effect.fn('share.applyChangesToCanonicalStore')(function* (
  config: ShareRuntime,
  team: ShareTeamConfig,
  changes: readonly ChangedFile[],
  options: {
    /** The caller recorded each version that Git replaced, so a note with another identity replaces the store copy. */
    readonly followIdentity?: boolean;
    readonly quiet?: boolean;
    /** Deleted paths of which HEAD has another spelling that differs only in the case. */
    readonly recased?: ReadonlySet<string>;
    readonly verifyPresence?: boolean;
  } = {},
) {
  const ov = NATIVE_RESOURCE_BACKEND;
  const failed: ChangedFile[] = [];
  const invalidatedUris = new Set<string>();
  for (const [index, change] of changes.entries()) {
    if (options.quiet !== true && index > 0 && index % 100 === 0)
      yield* Console.log(`Processed ${index} of ${changes.length} shared files.`);
    const artifact =
      Effect2.pipe(change.relativePath, EffectString.startsWith(`${SHAREABLE_ARTIFACT_DIR}/`)) &&
      Effect2.pipe(change.relativePath, EffectString.endsWith('.md'));
    if (!artifact && !isShareableMemoryPath(change.relativePath)) {
      continue;
    }
    // Such a path was never in the store, and it can stay in the list after its file is gone.
    if (change.status === 'removed' && !(yield* isStorablePath(change.relativePath))) continue;
    let normalizedChange = change;
    let changeLabel = conflictId(team.name, change.relativePath);
    const applyResult = yield* Effect.result(
      Effect.gen(function* () {
        normalizedChange = yield* normalizePendingChange({config: team, name: team.name}, change);
        const uri = yield* workfileToResourceUri(config, team, normalizedChange.path);
        changeLabel = uri;
        const fs = yield* FileSystem.FileSystem;
        const identityLockPlan = yield* sharedIdentityLockPlan(config, ov, team.worktree, uri, normalizedChange);
        return yield* withMemoryUriLocks(
          fs,
          config.agentContextHome,
          [uri, ...identityLockPlan.lockKeys],
          Effect.gen(function* () {
            // Under the URI lock: a worktree file that appeared or went away since the change was listed fails the
            // change, and the caller lists it again.
            if (
              options.verifyPresence === true &&
              (yield* isShareFile(team.worktree, normalizedChange.path)) !== (normalizedChange.status !== 'removed')
            )
              return yield* ShareOperationError.make({message: `${uri} changed in the worktree during the apply.`});
            if (normalizedChange.status === 'removed') {
              const recased = options.recased?.has(normalizedChange.relativePath) === true;
              const currentContent = yield* readExistingMemoryContent(config, ov, uri).pipe(
                // A crash after the ingest of the other spelling: the store has no resource with this one.
                Effect.catchTag('ResourcePathUnsafe', error => (recased ? Effect.void : Effect.fail(error))),
              );
              if (currentContent !== undefined) {
                invalidatedUris.add(uri);
                yield* removeMemoryUri(config, ov, uri, false, options);
              }
              if (recased)
                // Without it, the add of the other name fails with a message and stays in the list.
                yield* removeEmptyDirectories(
                  config,
                  EffectString.slice(0, uri.length - normalizedChange.relativePath.length)(uri),
                  normalizedChange.relativePath,
                ).pipe(Effect.ignore);
              return;
            }
            if (!(yield* isShareFile(team.worktree, normalizedChange.path))) {
              return;
            }
            // Either 'modified' or 'added' from git's perspective; the file on disk
            // was just rewritten by the pull-rebase and OV's index needs to catch up.
            // Both cases collapse to the same OV-side rule: if the URI already exists,
            // we must write with 'replace' (the create path's retry loop snapshots
            // existedBeforeWrite=true and would burn every attempt against an
            // ALREADY_EXISTS error). 'added' lands here when OV has the URI from an
            // earlier path — a prior share init/sync, or a local publish that wrote
            // the URI before the corresponding upstream commit landed in this clone.
            const content = yield* readSharedInboundFileContent(uri, team.worktree, normalizedChange.path);
            let currentContent = yield* readExistingMemoryContent(config, ov, uri);
            let newIdentity = false;
            if (
              currentContent !== undefined &&
              normalizedChange.previousPurged === true &&
              !sharedMemoryContentsEquivalent(currentContent, content)
            ) {
              // The file is a new memory at the path of a purged one, so the identity of the old one does not count.
              invalidatedUris.add(uri);
              yield* removeMemoryUri(config, ov, uri, false, options);
              currentContent = undefined;
            }
            if (currentContent !== undefined) {
              const identityConflict = artifact
                ? undefined
                : sharedMemoryIdentityConflict(uri, currentContent, content);
              if (identityConflict !== undefined) {
                if (
                  identityLockPlan.currentContent === undefined ||
                  identityLockPlan.incomingContent === undefined ||
                  !sharedMemoryContentsEquivalent(currentContent, identityLockPlan.currentContent) ||
                  !sharedMemoryContentsEquivalent(content, identityLockPlan.incomingContent)
                ) {
                  return yield* ShareOperationError.make({
                    message: `Refusing shared update for ${uri}: memory identity changed while acquiring update locks.`,
                  });
                }
                const memoryId = parseMemoryDocument(uri, content)?.metadata.memoryId;
                // Somebody deleted the note and published another one, or two people created it. Without an edit that
                // Git does not have, nothing is lost here: the earlier text stays in the Git history.
                newIdentity =
                  identityConflict.kind === 'changed' &&
                  (options.followIdentity === true ||
                    (yield* isGitVersion(team.worktree, uri, normalizedChange.relativePath, currentContent)));
                if (!newIdentity || memoryId === undefined)
                  return yield* ShareOperationError.make({message: identityConflict.message});
                yield* assertSharedMemoryIdentityAvailable(config, {config: team, name: team.name}, uri, memoryId);
              }
              if (
                artifact
                  ? currentContent === content
                  : sharedMemoryContentsEquivalent(currentContent, content) &&
                    countManagedMemoryFieldsTrailers(currentContent) <= 1
              ) {
                return;
              }
              if (options.quiet !== true) {
                yield* Console.warn(
                  `share sync: ${uri}: replacing local shared cache content with the remote version.`,
                );
              }
            }
            yield* ensureSharedDirectoryChain(config, ov, uri, false, options);
            const writeMode: 'create' | 'replace' = currentContent !== undefined ? 'replace' : 'create';
            const writeCheck = artifact
              ? Effect.void
              : newIdentity && currentContent !== undefined
                ? verifySharedMemoryContentUnchanged(config, uri, currentContent)
                : verifySharedMemoryIdentityContinuity(config, uri, content);
            yield* writeMemoryFileChecked(config, ov, uri, content, writeMode, false, writeCheck, {
              ...options,
              onWriteStarted: () => {
                invalidatedUris.add(uri);
              },
            });
          }),
        );
      }),
    );
    if (Result.isFailure(applyResult)) {
      const err = applyResult.failure;
      const message = err instanceof Error ? err.message : String(err);
      if (options.quiet !== true) {
        yield* Console.warn(
          `share sync: ${shownPath(changeLabel)}: ingest failed — will retry on the next sync. ${shownText(message)}`,
        );
      }
      failed.push(normalizedChange);
    }
  }
  return {failed, invalidatedUris: [...invalidatedUris]};
});

/** True for a path that can be in the store. Anyone who pushes can give a file another name, such as with a line break. */
const isStorablePath = (relativePath: string) =>
  Effect.try({
    catch: () => ShareOperationError.make({message: 'No resource name.'}),
    try: () => parseResourceId(`threadnote://user/share/${assertSafeShareRelativePath(relativePath)}`),
  }).pipe(Effect.match({onFailure: () => false, onSuccess: () => true}));

/** Removes the directories above a removed memory that are empty now, so the same name with another case fits there. */
const removeEmptyDirectories = Effect.fn('share.removeEmptyDirectories')(function* (
  config: ShareRuntime,
  root: string,
  relativePath: string,
) {
  const store = yield* ResourceStore;
  const location = resourceStoreLocation(config);
  const names = EffectString.split('/')(relativePath);
  // The first name is the kind of the memory, and the store keeps its directory.
  for (let length = names.length - 1; length > 1; length--) {
    const uri = `${root}${EffectArray.join(names.slice(0, length), '/')}`;
    const entries = yield* store.list(location, uri, {recursive: true});
    if (EffectArray.some(entries, entry => entry.type === 'file')) return;
    yield* store.remove(location, uri, {recursive: true});
  }
});

const sharedIdentityLockPlan = Effect.fn('share.identityLockPlan')(function* (
  config: ShareRuntime,
  ov: string,
  worktree: string,
  uri: string,
  change: ChangedFile,
) {
  if (isSharedArtifactUri(uri) || change.status === 'removed' || !(yield* isShareFile(worktree, change.path))) {
    return {currentContent: undefined, incomingContent: undefined, lockKeys: [] as string[]};
  }
  const incomingContent = yield* readSharedInboundFileContent(uri, worktree, change.path);
  const currentContent = yield* readExistingMemoryContent(config, ov, uri);
  const currentMemoryId =
    currentContent === undefined ? undefined : parseMemoryDocument(uri, currentContent)?.metadata.memoryId;
  const incomingMemoryId = parseMemoryDocument(uri, incomingContent)?.metadata.memoryId;
  return {
    currentContent,
    incomingContent,
    lockKeys: EffectArray.filter(
      [memoryIdentityLockKey(currentMemoryId), memoryIdentityLockKey(incomingMemoryId)],
      (key): key is string => key !== undefined,
    ),
  };
});

const readExistingMemoryContent = Effect.fn('share.readExistingMemoryContent')(function* (
  config: ShareRuntime,
  ov: string,
  uri: string,
) {
  if (!(yield* resourceExistsStrict(ov, config, uri))) {
    return undefined;
  }
  const store = yield* ResourceStore;
  return yield* store.read(resourceStoreLocation(config), uri);
});

/**
 * Applies shared worktree files to the native canonical store, as a share sync does, and refreshes recall. The team
 * memory writer uses it after Git brings in remote content, so server reads and the next update base follow Git. Under
 * the URI lock of each file, a status that no longer matches the worktree fails that change. Returns the changes that
 * could not be applied.
 */
export const applySharedWorktreeFilesToCanonicalStore = Effect.fn('share.applySharedWorktreeFilesToCanonicalStore')(
  function* (config: ShareRuntime, teamName: string, changes: readonly ChangedFile[]) {
    const team = yield* resolveTeam(config, teamName);
    // Deletions first, so the identity of a moved memory is free at its new path.
    const ordered = [
      ...EffectArray.filter(changes, change => change.status === 'removed'),
      ...EffectArray.filter(changes, change => change.status !== 'removed'),
    ];
    const result = yield* applyChangesToCanonicalStore(config, team.config, ordered, {
      followIdentity: true,
      quiet: true,
      verifyPresence: true,
    });
    if (result.invalidatedUris.length > 0)
      yield* refreshRecallDerivedIndexesAfterCanonicalMutation(config, result.invalidatedUris);
    return result.failed;
  },
);

const applyAndPersistChanges = Effect.fn('share.applyAndPersistChanges')(function* (
  config: ShareRuntime,
  team: ShareTeamConfig,
  state: AutoShareState,
  changes: readonly ChangedFile[],
  options: {
    /** Takes the status of each change from HEAD. The set names worktree files that HEAD need not have. */
    readonly atHead?: ReadonlySet<string>;
    readonly quiet?: boolean;
  } = {},
) {
  if (changes.length === 0) {
    return {failed: [], warnings: []};
  }
  // Persist intent BEFORE applying so a crash mid-apply doesn't lose state.
  state.pendingReindexes.set(team.name, changes);
  yield* writePendingReindexes(config, state);
  const listed =
    options.atHead === undefined ? {changes} : yield* changesAtHead(team.worktree, changes, options.atHead);
  const result = yield* applyChangesToCanonicalStore(config, team, listed.changes, {...options, ...listed});
  if (result.failed.length > 0) {
    const failed = yield* Effect.forEach(result.failed, change =>
      materializePreviousContentForPendingConflict(team.worktree, change),
    );
    state.pendingReindexes.set(team.name, failed);
  } else {
    state.pendingReindexes.delete(team.name);
  }
  yield* writePendingReindexes(config, state);
  const refresh =
    result.invalidatedUris.length > 0
      ? yield* refreshRecallDerivedIndexesAfterCanonicalMutation(config, result.invalidatedUris).pipe(
          Effect.interruptible,
        )
      : undefined;
  const warnings =
    refresh?.state === 'deferred'
      ? [
          `Shared team "${team.name}" canonical changes are preserved, but recall refresh is deferred. ${refresh.repair}`,
        ]
      : [];
  return {failed: result.failed, warnings};
});

const sharedWorktreeChanges = Effect.fn('share.worktreeChanges')(function* (
  config: ShareRuntime,
  team: ShareTeamConfig,
  missingOnly: boolean,
) {
  const changes: ChangedFile[] = [];
  for (const file of yield* walkMemoryFiles(team.worktree)) {
    const uri = yield* workfileToResourceUri(config, team, file);
    if (missingOnly) {
      const exists = yield* Effect.result(resourceExistsStrict(NATIVE_RESOURCE_BACKEND, config, uri));
      if (Result.isSuccess(exists) && exists.success) continue;
    }
    // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The platform separator is not proven nonempty; preserve native split semantics.
    const relativePath = EffectArray.join((yield* pathRelative(team.worktree, file)).split(yield* pathSeparator), '/');
    changes.push({path: file, relativePath, status: 'added'});
  }
  return changes;
});

export const ingestSharedWorktree = Effect.fn('share.ingestSharedWorktree')(function* (
  config: ShareRuntime,
  team: ShareTeamConfig,
  refused?: ShareInitOptions['refuseIngest'],
) {
  const state = autoShareState(config);
  yield* loadPendingReindexes(config, state);
  const listed = mergeChanges(
    state.pendingReindexes.get(team.name) ?? [],
    yield* sharedWorktreeChanges(config, team, false),
  );
  const changes =
    refused === undefined
      ? listed
      : yield* Effect.filter(listed, change =>
          change.status === 'removed'
            ? Effect.succeed(true)
            : Effect.map(refused(team.worktree, change.relativePath), refusal => !refusal),
        );
  const result = yield* applyAndPersistChanges(config, team, state, changes);
  for (const warning of result.warnings) yield* Console.warn(warning);
  if (result.failed.length > 0) {
    return yield* ShareOperationError.make({
      message: `Shared import preserved ${changes.length - result.failed.length} file(s); ${result.failed.length} file(s) remain pending. Run threadnote share sync --team ${team.name} to retry.`,
    });
  }
  return changes.length;
});

const materializePreviousContentForPendingConflict = Effect.fn('share.materializePreviousContentForPendingConflict')(
  function* (worktree: string, change: ChangedFile) {
    if (change.previousContent !== undefined || change.previousRevision === undefined) {
      return change;
    }
    const previousContent = yield* gitFileContent(worktree, change.previousRevision, change.relativePath);
    return previousContent === undefined ? change : {...change, previousContent, previousRevision: undefined};
  },
);
