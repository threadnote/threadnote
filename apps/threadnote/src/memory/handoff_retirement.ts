import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {
  Array as EffectArray,
  Clock,
  Console,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Record as EffectRecord,
  Result,
} from 'effect';
import * as EffectString from 'effect/String';
import type {MemoryMetadata, MemoryRecord} from '@threadnote/memory/document';
import {memoryIdFromIdentityAlias} from '@threadnote/memory/identity-alias';
import {isWorkflowRunArtifact} from '@threadnote/memory/workflow-record';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {refreshRecallDerivedIndexesAfterCanonicalMutation} from '@threadnote/recall/mcp/refresh';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {uriSegment} from '@threadnote/workspace/manifest';
import {captureConsole} from '../effect/console.js';
import {gitValue, resolveRepoName} from '../utils.js';
import {runArchive} from './archive.js';
import {readMaintenanceMemoryRecords} from './maintenance/records.js';

const DAY_MILLISECONDS = 86_400_000;
/** Two sessions can work on one branch, so a newer handoff replaces an older one only after a day. */
const REPLACED_IDLE_DAYS = 1;
/** Finished work keeps its handoff for a week, because the next session often starts from it. */
const FINISHED_IDLE_DAYS = 7;
const IDLE_DAYS = 30;
/** A save archives a few old handoffs. A larger backlog needs the command, which shows a dry run. */
const AUTOMATIC_LIMIT = 25;

type RetirementReason = 'branch-gone' | 'branch-merged' | 'idle' | 'newer-for-branch';

const REASON_TEXT: Readonly<Record<RetirementReason, string>> = {
  'newer-for-branch': 'a newer handoff has the same branch',
  'branch-merged': `the branch is merged, and the handoff is unchanged for ${FINISHED_IDLE_DAYS} days`,
  'branch-gone': `the branch is deleted, and the handoff is unchanged for ${FINISHED_IDLE_DAYS} days`,
  idle: `the handoff is unchanged for ${IDLE_DAYS} days`,
};

interface RetirementRepository {
  readonly id: string;
  readonly defaultBranch: string;
  /** Short names of local and remote branches. */
  readonly branches: ReadonlySet<string>;
  /** Merged branches without a checkout. A branch that is checked out can have work that is not committed. */
  readonly finishedBranches: ReadonlySet<string>;
}

interface HandoffRetirement {
  readonly reason: RetirementReason;
  readonly record: MemoryRecord;
}

/** One value for all worktrees of a clone. It is a hash, so a handoff does not contain the path. */
const repositoryOf = Effect.fn('handoffRetirement.repositoryOf')(function* (cwd: string) {
  const path = yield* Path.Path;
  const directory = yield* gitValue(['rev-parse', '--path-format=absolute', '--git-common-dir'], cwd);
  // Git before 2.31 does not know the option: it prints the option and a relative path, the same for each clone.
  return directory !== undefined && path.isAbsolute(directory)
    ? {directory, id: EffectString.slice(0, 16)(sha256HexSync(directory))}
    : undefined;
});

/** The value that a handoff of this clone has, and when the clone was made. Another clone can have had this folder. */
export const cloneOf = Effect.fn('handoffRetirement.cloneOf')(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const repository = yield* repositoryOf(cwd);
  if (repository === undefined) return undefined;
  const createdAt = Option.getOrUndefined((yield* fs.stat(repository.directory)).birthtime)?.getTime() ?? 0;
  // Some file systems do not keep this time.
  return createdAt > 0 ? {createdAt, id: repository.id} : undefined;
});

/** The branch facts that a new handoff keeps, or nothing outside a branch. */
export const handoffBranchMetadata = Effect.fn('handoffRetirement.branchMetadata')(
  function* (cwd: string) {
    const sourceBranch = yield* gitValue(['branch', '--show-current'], cwd);
    const sourceRepository = (yield* repositoryOf(cwd))?.id;
    return sourceBranch && sourceRepository ? {sourceBranch, sourceRepository} : {};
  },
  Effect.orElseSucceed((): Pick<MemoryMetadata, 'sourceBranch' | 'sourceRepository'> => ({})),
);

/** Choose the handoffs that are no longer active work, from Git facts and dates only. */
const selectRetirements = (
  records: readonly MemoryRecord[],
  repository: RetirementRepository | undefined,
  now: number,
): readonly HandoffRetirement[] => {
  const changedAt = (record: MemoryRecord) => {
    const value = Date.parse(record.metadata.updatedAt ?? record.metadata.timestamp);
    // A date that is missing or in the future gives no proof of age.
    return Number.isFinite(value) && value <= now ? value : undefined;
  };
  const taskBranch = (record: MemoryRecord) =>
    repository !== undefined &&
    record.metadata.sourceRepository === repository.id &&
    record.metadata.sourceBranch !== repository.defaultBranch
      ? record.metadata.sourceBranch
      : undefined;
  const newest = new Map<string, number>();
  for (const record of records) {
    const branch = taskBranch(record);
    const changed = changedAt(record);
    if (branch !== undefined && changed !== undefined) newest.set(branch, Math.max(newest.get(branch) ?? 0, changed));
  }
  const reasonFor = (record: MemoryRecord): RetirementReason | undefined => {
    const changed = changedAt(record);
    if (changed === undefined) return undefined;
    // The author asked to look at this handoff later.
    const {reviewAfter} = record.metadata;
    if (reviewAfter !== undefined && Date.parse(reviewAfter) > now) return undefined;
    const idle = (now - changed) / DAY_MILLISECONDS;
    const branch = taskBranch(record);
    if (repository !== undefined && branch !== undefined) {
      if (idle >= REPLACED_IDLE_DAYS && changed < (newest.get(branch) ?? 0)) return 'newer-for-branch';
      if (idle >= FINISHED_IDLE_DAYS && !repository.branches.has(branch)) return 'branch-gone';
      if (idle >= FINISHED_IDLE_DAYS && repository.finishedBranches.has(branch)) return 'branch-merged';
    }
    return idle >= IDLE_DAYS ? 'idle' : undefined;
  };
  return EffectArray.flatMap(records, record => {
    const reason = reasonFor(record);
    return reason === undefined ? [] : [{reason, record}];
  });
};

const listRefs = Effect.fn('handoffRetirement.refs')(function* (cwd: string, ...options: readonly string[]) {
  const output = yield* gitValue(
    // The fixed end keeps an empty last field, because `gitValue` trims its output.
    ['for-each-ref', '--format=%(refname)%09%(worktreepath)%09.', ...options, 'refs/heads', 'refs/remotes'],
    cwd,
  );
  return output ? EffectString.split('\n')(output) : undefined;
});

/** Without a complete answer from Git there are no Git facts, so a failed command never retires a handoff. */
const readRepository = Effect.fn('handoffRetirement.repository')(function* (cwd: string) {
  const id = (yield* repositoryOf(cwd))?.id;
  if (id === undefined) return undefined;
  const remoteHead = yield* gitValue(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], cwd);
  for (const ref of [...(remoteHead ? [remoteHead] : []), 'origin/main', 'main', 'origin/master', 'master']) {
    const tip = yield* gitValue(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], cwd);
    if (!tip) continue;
    const refs = yield* listRefs(cwd);
    const merged = new Set(yield* listRefs(cwd, `--merged=${tip}`));
    if (refs === undefined || merged.size === 0) return undefined;
    const branches = new Set<string>();
    const open = new Set<string>();
    for (const line of refs) {
      const [name = '', worktree = ''] = EffectString.split('\t')(line);
      const branch = EffectString.replace(/^refs\/(?:heads|remotes\/[^/]+)\//u, '')(name);
      branches.add(branch);
      if (worktree !== '' || !merged.has(line)) open.add(branch);
    }
    return {
      branches,
      defaultBranch: EffectString.replace(/^origin\//u, '')(ref),
      finishedBranches: new Set(EffectArray.filter([...branches], branch => !open.has(branch))),
      id,
    } satisfies RetirementRepository;
  }
  return undefined;
});

/** A relation needs an active target, so a handoff that an active memory has a relation to stays. */
const withoutLinkedHandoffs = Effect.fn('handoffRetirement.withoutLinked')(function* (
  config: RuntimeConfig,
  plan: readonly HandoffRetirement[],
) {
  if (plan.length === 0) return plan;
  const active = EffectArray.filter(
    yield* readMaintenanceMemoryRecords(config),
    ({metadata}) => metadata.status === 'active' && (metadata.relations ?? []).length > 0,
  );
  let kept = plan;
  for (;;) {
    const retired = new Set(EffectArray.map(kept, item => item.record.uri));
    const linked = new Set(
      EffectArray.flatMap(active, ({metadata, uri}) =>
        retired.has(uri)
          ? []
          : EffectArray.map(
              metadata.relations ?? [],
              relation => memoryIdFromIdentityAlias(relation.uri) ?? relation.uri,
            ),
      ),
    );
    const next = EffectArray.filter(
      kept,
      ({record}) => !linked.has(record.uri) && !linked.has(record.metadata.memoryId ?? record.uri),
    );
    // A handoff that stays can have a relation to the next one, so look again until nothing changes.
    if (next.length === kept.length) return kept;
    kept = next;
  }
});

export const planHandoffRetirement = Effect.fn('handoffRetirement.plan')(function* (
  config: RuntimeConfig,
  options: {readonly cwd?: string; readonly project?: string},
) {
  const path = yield* Path.Path;
  const records = EffectArray.filter(
    yield* readMaintenanceMemoryRecords(config, {
      directory: path.join('handoffs', 'active', ...(options.project ? [uriSegment(options.project)] : [])),
    }),
    ({metadata}) => metadata.kind === 'handoff' && metadata.status === 'active' && !isWorkflowRunArtifact(metadata),
  );
  const repository = options.cwd === undefined ? undefined : yield* readRepository(options.cwd);
  return yield* withoutLinkedHandoffs(config, selectRetirements(records, repository, yield* Clock.currentTimeMillis));
});

/** Archive each handoff. A handoff that changed after the plan stays active. */
const applyRetirement = Effect.fn('handoffRetirement.apply')(function* (
  config: RuntimeConfig,
  plan: readonly HandoffRetirement[],
) {
  const changed: string[] = [];
  let archived = 0;
  for (const {record} of plan) {
    changed.push(record.uri);
    const result = yield* captureConsole(
      runArchive(config, record.uri, {
        deferRecallIndexRefresh: true,
        expectedContent: record.content,
        invalidatedUris: changed,
      }),
    ).pipe(Effect.result);
    if (Result.isSuccess(result)) archived += 1;
  }
  if (changed.length > 0) yield* refreshRecallDerivedIndexesAfterCanonicalMutation(config, changed);
  return {archived, failed: plan.length - archived};
});

/** Tell if more old handoffs wait than a save archives itself. */
export const hasHandoffBacklog = Effect.fn('handoffRetirement.hasBacklog')(function* (config: RuntimeConfig) {
  return (yield* planHandoffRetirement(config, {})).length > AUTOMATIC_LIMIT;
});

/** Archive the old handoffs of one project, unless there are so many that the user must see them first. */
export const retireProjectHandoffs = Effect.fn('handoffRetirement.project')(function* (
  config: RuntimeConfig,
  options: {readonly cwd: string; readonly project: string},
) {
  const plan = yield* planHandoffRetirement(config, options);
  if (plan.length <= AUTOMATIC_LIMIT) yield* applyRetirement(config, plan);
});

/**
 * Start the pass after a save and do not wait for it. A `saved` result still refreshes the index, but the new handoff is
 * written and the one that it replaces is gone.
 */
export const startHandoffRetirement = Effect.fn('handoffRetirement.start')(function* (
  config: RuntimeConfig,
  saved: CallToolResult,
  options: {readonly callerCwd: string | undefined; readonly project: string | undefined},
) {
  const {callerCwd: cwd} = options;
  const state = Predicate.hasProperty(saved.structuredContent, 'state') ? saved.structuredContent.state : 'complete';
  if (saved.isError === true || (state !== 'complete' && state !== 'saved') || cwd === undefined) return;
  yield* Effect.gen(function* () {
    const project = options.project ?? (yield* resolveRepoName(cwd));
    if (project !== undefined) yield* retireProjectHandoffs(config, {cwd, project});
  }).pipe(
    Effect.catchCause(() =>
      Effect.logWarning('Old handoffs could not be archived; the next handoff save tries again.'),
    ),
    Effect.forkDetach,
  );
});

export const runRetireHandoffs = Effect.fn('handoffRetirement.run')(function* (
  config: RuntimeConfig,
  options: {readonly apply: boolean; readonly cwd: string},
) {
  const plan = yield* planHandoffRetirement(config, {cwd: options.cwd});
  if (plan.length === 0) return yield* Console.log('No old handoffs to archive.');
  yield* Console.log(`${options.apply ? 'Archiving' : 'Would archive'} ${plan.length} old handoff(s):`);
  for (const [reason, text] of EffectRecord.toEntries(REASON_TEXT)) {
    const count = EffectArray.filter(plan, item => item.reason === reason).length;
    if (count > 0) yield* Console.log(`- ${count}: ${text}`);
  }
  if (!options.apply)
    return yield* Console.log(
      'This deletes nothing, and links to most archived handoffs still work. Run again with --apply to archive.',
    );
  const {archived, failed} = yield* applyRetirement(config, plan);
  yield* Console.log(
    `Archived ${archived} handoff(s).${failed > 0 ? ` ${failed} failed: each one is still active or already in the archive.` : ''}`,
  );
});
