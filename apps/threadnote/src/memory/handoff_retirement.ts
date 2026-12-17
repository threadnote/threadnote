import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {Array as EffectArray, Clock, Console, Effect, FileSystem, Path, Record as EffectRecord, Result} from 'effect';
import * as EffectString from 'effect/String';
import {parseMemoryDocument, type MemoryRecord} from '@threadnote/memory/document';
import {localUserMemoriesRoot} from '@threadnote/memory/local-path';
import {refreshRecallDerivedIndexesAfterCanonicalMutation} from '@threadnote/recall/mcp/refresh';
import {canonicalResourceUri} from '@threadnote/store/resource-id';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {uriSegment} from '@threadnote/workspace/manifest';
import {captureConsole} from '../effect/console.js';
import {gitValue, resolveRepoName} from '../utils.js';
import {runArchive} from './archive.js';

const DAY_MILLISECONDS = 86_400_000;
/** Finished work keeps its handoff for a week, because the next session often starts from it. */
const FINISHED_IDLE_DAYS = 7;
const IDLE_DAYS = 30;
/** A save archives a few old handoffs. A larger backlog first needs the command, which shows a dry run. */
export const AUTOMATIC_RETIREMENT_LIMIT = 25;

export type HandoffRetirementReason = 'branch-gone' | 'delivered' | 'idle' | 'newer-for-branch';

export const HANDOFF_RETIREMENT_REASONS: Readonly<Record<HandoffRetirementReason, string>> = {
  'newer-for-branch': 'a newer handoff has the same branch',
  'branch-gone': `the branch is deleted, and the handoff is unchanged for ${FINISHED_IDLE_DAYS} days`,
  delivered: `the work is in the default branch, and the handoff is unchanged for ${FINISHED_IDLE_DAYS} days`,
  idle: `the handoff is unchanged for ${IDLE_DAYS} days`,
};

interface RetirementRepository {
  readonly project: string;
  readonly defaultBranch: string;
  /** Short names of local and remote branches. */
  readonly branches: ReadonlySet<string>;
  /** Branches whose last commit is in the default branch. */
  readonly mergedBranches: ReadonlySet<string>;
  readonly deliveredCommits: ReadonlySet<string>;
}

export interface HandoffRetirement {
  readonly reason: HandoffRetirementReason;
  readonly record: MemoryRecord;
}

const changedAt = (record: MemoryRecord) => {
  const value = Date.parse(record.metadata.updatedAt ?? record.metadata.timestamp);
  return Number.isFinite(value) ? value : undefined;
};

const idleDays = (record: MemoryRecord, now: number) => {
  const changed = changedAt(record);
  return changed === undefined ? 0 : (now - changed) / DAY_MILLISECONDS;
};

const branchKey = (record: MemoryRecord) =>
  record.metadata.sourceBranch === undefined
    ? undefined
    : `${record.metadata.project ?? ''}\0${record.metadata.sourceBranch}`;

/** Choose the handoffs that are no longer active work, from Git facts and dates only. */
export function selectHandoffRetirements(
  records: readonly MemoryRecord[],
  repository: RetirementRepository | undefined,
  now: number,
): readonly HandoffRetirement[] {
  const newest = new Map<string, MemoryRecord>();
  for (const record of records) {
    const key = branchKey(record);
    if (key === undefined) continue;
    const known = newest.get(key);
    if (known === undefined || (changedAt(record) ?? 0) > (changedAt(known) ?? 0)) newest.set(key, record);
  }
  const reasonFor = (record: MemoryRecord): HandoffRetirementReason | undefined => {
    const {project, reviewAfter, sourceBranch, sourceCommit} = record.metadata;
    // The author asked to look at this handoff later.
    if (reviewAfter !== undefined && Date.parse(reviewAfter) > now) return undefined;
    const idle = idleDays(record, now);
    if (repository !== undefined && project === repository.project) {
      const branch = sourceBranch === repository.defaultBranch ? undefined : sourceBranch;
      const key = branchKey(record);
      if (branch !== undefined && key !== undefined && newest.get(key) !== record) return 'newer-for-branch';
      if (idle >= FINISHED_IDLE_DAYS) {
        if (branch !== undefined && !repository.branches.has(branch)) return 'branch-gone';
        if (branch !== undefined && repository.mergedBranches.has(branch)) return 'delivered';
        if (sourceCommit !== undefined && repository.deliveredCommits.has(sourceCommit)) return 'delivered';
      }
    }
    return idle >= IDLE_DAYS ? 'idle' : undefined;
  };
  return EffectArray.flatMap(records, record => {
    const reason = reasonFor(record);
    return reason === undefined ? [] : [{reason, record}];
  });
}

const readActiveHandoffs = Effect.fn('handoffRetirement.read')(function* (config: RuntimeConfig, project?: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = path.join(yield* localUserMemoriesRoot(config), 'handoffs', 'active');
  const list = (directory: string) =>
    fs.readDirectory(directory).pipe(Effect.orElseSucceed((): readonly string[] => []));
  const records: MemoryRecord[] = [];
  for (const segment of project === undefined ? yield* list(root) : [uriSegment(project)]) {
    const names = EffectArray.filter(yield* list(path.join(root, segment)), EffectString.endsWith('.md'));
    const read = yield* Effect.forEach(
      names,
      name =>
        fs.readFileString(path.join(root, segment, name)).pipe(
          Effect.map(content =>
            parseMemoryDocument(
              canonicalResourceUri('user', [uriSegment(config.user), 'memories', 'handoffs', 'active', segment, name]),
              content,
            ),
          ),
          Effect.orElseSucceed(() => undefined),
        ),
      {concurrency: 16},
    );
    for (const record of read)
      if (record?.metadata.kind === 'handoff' && record.metadata.status === 'active') records.push(record);
  }
  return records;
});

const readBranches = Effect.fn('handoffRetirement.branches')(function* (cwd: string, mergedInto?: string) {
  const output = yield* gitValue(
    [
      'for-each-ref',
      '--format=%(refname)',
      ...(mergedInto === undefined ? [] : [`--merged=${mergedInto}`]),
      'refs/heads',
      'refs/remotes',
    ],
    cwd,
  );
  if (output === undefined || output === '') return undefined;
  return new Set(
    EffectArray.map(EffectString.split('\n')(output), EffectString.replace(/^refs\/(?:heads|remotes\/[^/]+)\//u, '')),
  );
});

/** Without a complete answer from Git there are no Git facts, so a failed command never retires a handoff. */
const readRepository = Effect.fn('handoffRetirement.repository')(function* (
  cwd: string,
  records: readonly MemoryRecord[],
  now: number,
) {
  const project = yield* resolveRepoName(cwd);
  if (project === undefined) return undefined;
  const remoteHead = yield* gitValue(['symbolic-ref', '--quiet', '--short', 'refs/remotes/origin/HEAD'], cwd);
  for (const ref of [...(remoteHead ? [remoteHead] : []), 'origin/main', 'main', 'origin/master', 'master']) {
    const tip = yield* gitValue(['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`], cwd);
    if (!tip) continue;
    const branches = yield* readBranches(cwd);
    const mergedBranches = yield* readBranches(cwd, tip);
    if (branches === undefined || mergedBranches === undefined) return undefined;
    const commits = new Set(
      EffectArray.flatMap(records, record => {
        const {project: owner, sourceCommit} = record.metadata;
        const idle = idleDays(record, now);
        return owner === project && sourceCommit !== undefined && idle >= FINISHED_IDLE_DAYS && idle < IDLE_DAYS
          ? [sourceCommit]
          : [];
      }),
    );
    const delivered = yield* Effect.filter(
      [...commits],
      commit =>
        gitValue(['merge-base', '--is-ancestor', commit, tip], cwd).pipe(Effect.map(output => output !== undefined)),
      {concurrency: 8},
    );
    return {
      branches,
      defaultBranch: EffectString.replace(/^origin\//u, '')(ref),
      deliveredCommits: new Set(delivered),
      mergedBranches,
      project,
    } satisfies RetirementRepository;
  }
  return undefined;
});

export const planHandoffRetirement = Effect.fn('handoffRetirement.plan')(function* (
  config: RuntimeConfig,
  options: {readonly cwd?: string; readonly project?: string},
) {
  const now = yield* Clock.currentTimeMillis;
  const records = yield* readActiveHandoffs(config, options.project);
  const repository = options.cwd === undefined ? undefined : yield* readRepository(options.cwd, records, now);
  return selectHandoffRetirements(records, repository, now);
});

/** Archive each handoff. Its old address stays readable, and a handoff that changed after the plan stays active. */
export const applyHandoffRetirement = Effect.fn('handoffRetirement.apply')(function* (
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

const backlogMarker = Effect.fn('handoffRetirement.marker')(function* (config: RuntimeConfig) {
  const path = yield* Path.Path;
  return path.join(config.agentContextHome, 'migration', `handoff-retirement-${uriSegment(config.user)}.done`);
});

const markBacklogDone = Effect.fn('handoffRetirement.markDone')(function* (config: RuntimeConfig) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const marker = yield* backlogMarker(config);
  yield* fs.makeDirectory(path.dirname(marker), {recursive: true, mode: 0o700});
  yield* fs.writeFileString(marker, 'done\n', {mode: 0o600});
});

/** Tell if old handoffs wait for the first run of the command. */
export const hasHandoffBacklog = Effect.fn('handoffRetirement.hasBacklog')(function* (config: RuntimeConfig) {
  const fs = yield* FileSystem.FileSystem;
  if (yield* fs.exists(yield* backlogMarker(config))) return false;
  return (yield* planHandoffRetirement(config, {})).length > AUTOMATIC_RETIREMENT_LIMIT;
});

/** After a save, archive the old handoffs of the same project. A large first backlog waits for the command. */
export const retireHandoffsAfterSave = Effect.fn('handoffRetirement.afterSave')(function* (
  config: RuntimeConfig,
  options: {readonly cwd: string; readonly project: string},
) {
  if (yield* hasHandoffBacklog(config)) return;
  yield* markBacklogDone(config);
  const plan = yield* planHandoffRetirement(config, options);
  yield* applyHandoffRetirement(config, EffectArray.take(plan, AUTOMATIC_RETIREMENT_LIMIT));
});

/** Start the pass after a successful save and do not wait for it: the save result must not depend on old handoffs. */
export const startHandoffRetirement = Effect.fn('handoffRetirement.start')(function* (
  config: RuntimeConfig,
  saved: CallToolResult,
  options: {readonly callerCwd: string | undefined; readonly project: string | undefined},
) {
  const {callerCwd: cwd} = options;
  if (saved.isError === true || cwd === undefined) return;
  yield* Effect.gen(function* () {
    const project = options.project ?? (yield* resolveRepoName(cwd));
    if (project !== undefined) yield* retireHandoffsAfterSave(config, {cwd, project});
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
  yield* Console.log(`${options.apply ? 'Archiving' : 'Would archive'} ${plan.length} old handoff(s):`);
  for (const [reason, text] of EffectRecord.toEntries(HANDOFF_RETIREMENT_REASONS)) {
    const count = EffectArray.filter(plan, item => item.reason === reason).length;
    if (count > 0) yield* Console.log(`- ${count}: ${text}`);
  }
  if (!options.apply) {
    yield* Console.log(
      'This deletes nothing. A handoff with a memory ID stays readable at its old address. Run again with --apply to archive.',
    );
    return;
  }
  const {archived, failed} = yield* applyHandoffRetirement(config, plan);
  yield* markBacklogDone(config);
  yield* Console.log(
    `Archived ${archived} handoff(s).${failed > 0 ? ` ${failed} could not be archived and stay active.` : ''}`,
  );
});
