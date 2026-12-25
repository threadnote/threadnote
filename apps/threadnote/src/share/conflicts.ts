import {Array as EffectArray, Option as EffectOption} from 'effect';
import {Console, Effect, FileSystem, Path, Result} from 'effect';

import {applyPublicationScrubber} from '@threadnote/platform/scrubber';
import {sha256Hex} from '@threadnote/platform/digest';
import {uriSegment} from '@threadnote/workspace/manifest';
import {loadRecallMemoryIdentities} from '@threadnote/recall/index';
import {parseMemoryDocument} from '@threadnote/memory/document';
import {isSystemMemoryName, localUserMemoriesRoot} from '@threadnote/memory/local-path';
import {
  memoryCodeCitationContentSharingBlocker,
  memoryCodeCitationSharingBlockerMessage,
} from '@threadnote/memory/code/citation-policy';

import type {
  ShareConflictOptions,
  ShareConflictResolveOptions,
  ShareConflictShowOptions,
  ShareConflictTake,
  ShareRemoveOptions,
  ShareRuntime,
} from '../types.js';

import {runBinaryCommandEffect} from '@threadnote/platform/command';
import {expandPath} from '@threadnote/platform/paths';
import {portablePath, requiredExecutable, safeTimestamp} from '../utils.js';

import type {ChangedFile, InspectedShareConflict, ResolvedTeam, ShareConflictSummary} from './core.js';

import {
  NATIVE_RESOURCE_BACKEND,
  SHAREABLE_MEMORY_KIND_DIRS,
  SHARED_SEGMENT,
  isShareableMemoryPath,
  ShareOperationError,
  assertSafeShareRelativePath,
  assertSharedMemoryIdentityContinuity,
  assertShareTeamWritable,
  autoShareState,
  canonicalResourceInput,
  establishedSharedMemoryIdentity,
  ensureSharedDirectoryChain,
  isShareFile,
  shownPath,
  shownText,
  loadPendingReindexes,
  mkdir,
  pathJoin,
  prepareSharedInboundContentEffect,
  readFile,
  readMemoryContent,
  readSharedInboundFileContent,
  readTeamsFile,
  reconcileMissingSharedMemoryIdentity,
  removeMemoryUri,
  resolveTeam,
  resourceExistsStrict,
  resourceUriToWorktreeRelative,
  sharedMemoryIdentityConflict,
  sharedMemoryContentsEquivalent,
  sharedTeamNameForUri,
  stripPersonalProvenanceForSharedPublication,
  verifySharedMemoryContentUnchanged,
  verifySharedMemoryIdentityContinuity,
  workfileToResourceUri,
  writeFile,
  writeMemoryFileChecked,
  writePendingReindexes,
} from './core.js';

import {
  assertSharedWorktreeFileReady,
  gitFileContent,
  gitOutput,
  assertShareWrite,
  parseCatFileBatch,
  SHARE_GIT_MAX_BLOB_BYTES,
  GIT_LOG_CONFIG,
  gitRequired,
  isShareGitOperationInProgress,
  publishShareGitChange,
  writeSharedWorktreeFile,
} from './git.js';
import {openRebaseSteps} from './note_merge.js';
import {isSharePurgedText, readSharePurgeTombstones} from './purge_tombstone.js';
import {shareBranches} from './remote_positions.js';
import {readShareReport, recordShareSyncNotices, reportKey} from './sync_notices.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

export const runShareConflicts = Effect.fn('share.runShareConflicts')(function* (
  config: ShareRuntime,
  options: ShareConflictOptions,
) {
  const conflicts = yield* listShareConflicts(config, options);
  if (conflicts.length === 0) {
    const team = options.team ? ` for team "${options.team}"` : '';
    yield* Console.log(`No pending shared memory conflicts${team}.`);
    return;
  }
  yield* Console.log(`Pending shared memory conflicts: ${conflicts.length}`);
  for (const conflict of conflicts) {
    const id = shownPath(conflict.id);
    yield* Console.log('');
    yield* Console.log(id);
    yield* Console.log(`  uri: ${shownPath(conflict.uri)}`);
    yield* Console.log(`  status: ${conflict.status}`);
    yield* Console.log(`  reason: ${shownText(conflict.reason)}`);
    yield* Console.log(`  show: threadnote share conflict show ${id}`);
    if (shareConflictCanTakeShared(conflict)) {
      yield* Console.log(`  take shared: threadnote share conflict resolve ${id} --take shared`);
    }
    yield* Console.log(`  take local: threadnote share conflict resolve ${id} --take local`);
    yield* Console.log(`  merged file: threadnote share conflict resolve ${id} --from-file merged.md`);
  }
});

export const runShareConflictShow = Effect.fn('share.runShareConflictShow')(function* (
  config: ShareRuntime,
  reference: string,
  options: ShareConflictShowOptions,
) {
  const detail = yield* showShareConflict(config, reference, options);
  yield* Console.log(`Conflict: ${shownPath(detail.id)}`);
  yield* Console.log(`URI: ${shownPath(detail.uri)}`);
  yield* Console.log(`Status: ${detail.status}`);
  yield* Console.log(`Reason: ${shownText(detail.reason)}`);
  yield* Console.log('');
  yield* Console.log(detail.diff);
  yield* Console.log('');
  yield* Console.log('Resolve:');
  for (const line of detail.resolutionGuidance) {
    yield* Console.log(`  ${line}`);
  }
});

export const runShareConflictResolve = Effect.fn('share.runShareConflictResolve')(function* (
  config: ShareRuntime,
  reference: string,
  options: ShareConflictResolveOptions,
) {
  const result = yield* resolveShareConflict(config, reference, options);
  for (const message of result.messages) {
    yield* Console.log(message);
  }
  if (result.backupPath) {
    yield* Console.log(`Backup: ${yield* portablePath(result.backupPath)}`);
  }
  for (const message of result.gitMessages) {
    yield* Console.log(message);
  }
  yield* Console.log(
    options.dryRun === true
      ? `Would resolve shared memory conflict: ${result.id}`
      : `Resolved shared memory conflict: ${result.id}`,
  );
});

export const listShareConflicts = Effect.fn('share.listShareConflicts')(function* (
  config: ShareRuntime,
  options: ShareConflictOptions = {},
) {
  const teams = yield* teamsForShareQuery(config, options.team);
  const state = autoShareState(config);
  yield* loadPendingReindexes(config, state);
  const summaries: ShareConflictSummary[] = [];
  for (const team of teams) {
    const pending = state.pendingReindexes.get(team.name) ?? [];
    for (const change of pending) {
      if (!isShareableMemoryPath(change.relativePath)) {
        continue;
      }
      // A path that the store refuses must not hide the conflicts of the other memories.
      yield* normalizePendingChange(team, change).pipe(
        Effect.flatMap(normalized => buildShareConflictSummary(config, team, normalized)),
        Effect.matchEffect({
          onFailure: error =>
            Console.error(
              `share conflicts: cannot show ${shownPath(conflictId(team.name, change.relativePath))}. ${shownText(error instanceof Error ? error.message : String(error))}`,
            ),
          onSuccess: summary => Effect.sync(() => void summaries.push(summary)),
        }),
      );
    }
  }
  return summaries;
});

export const showShareConflict = Effect.fn('share.showShareConflict')(function* (
  config: ShareRuntime,
  reference: string,
  options: ShareConflictShowOptions = {},
) {
  const conflict = yield* readPendingShareConflict(config, reference, options.team);
  const inspected = yield* inspectShareConflict(config, conflict.team, conflict.change);
  return {
    ...inspected,
    revision: yield* shareConflictRevision(inspected),
    diff: formatShareConflictDiff(inspected),
    resolutionGuidance: shareConflictResolutionGuidance(inspected),
  };
});

export const resolveShareConflict = Effect.fn('share.resolveShareConflict')(function* (
  config: ShareRuntime,
  reference: string,
  options: ShareConflictResolveOptions,
) {
  const fromFile = Effect2.pipe(options.fromFile, effectOptionalString =>
    effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
  );
  const mergedContent = options.mergedContent;
  const rawTake = options.take as string | undefined;
  if (rawTake !== undefined && rawTake !== 'shared' && rawTake !== 'local') {
    throw ShareOperationError.make({message: `Unsupported --take value "${rawTake}". Expected "shared" or "local".`});
  }
  const take = rawTake;
  if ((take ? 1 : 0) + (fromFile ? 1 : 0) + (mergedContent !== undefined ? 1 : 0) !== 1) {
    throw ShareOperationError.make({
      message:
        'Choose exactly one resolution: --take shared, --take local, --from-file <path>, or mergedContent via MCP.',
    });
  }
  const conflict = yield* readPendingShareConflict(config, reference, options.team);
  if (take !== 'shared') assertShareTeamWritable(conflict.team, 'publish conflict resolutions');
  yield* assertGitIsSettled(conflict.team);
  const inspected = yield* inspectShareConflict(config, conflict.team, conflict.change);
  if (
    take === 'local' &&
    (conflict.change.previousPurged === true || (yield* isEarlierVersion(conflict.team, inspected)))
  )
    return yield* ShareOperationError.make({
      message: `The local copy of ${shownPath(inspected.id)} is an earlier version of the shared file and has no edit of its own. Run \`threadnote share sync --team ${conflict.team.name}\` to take the shared change, or use --from-file for another text.`,
    });
  const dryRun = options.dryRun === true;
  if (
    options.expectedRevision !== undefined &&
    options.expectedRevision !== (yield* shareConflictRevision(inspected))
  ) {
    throw ShareOperationError.make({
      message: 'This conflict changed after you opened it. Reload the versions before resolving it.',
    });
  }
  const ov = NATIVE_RESOURCE_BACKEND;
  const messages: string[] = [];
  const gitMessages: string[] = [];
  const takeSharedPlan =
    take === 'shared' && inspected.status !== 'removed'
      ? yield* prepareTakeSharedPlan(config, conflict.team, inspected, options.push)
      : undefined;
  const backupPath = dryRun ? undefined : yield* backupShareConflict(config, inspected);

  if (take === 'shared') {
    if (inspected.status === 'removed') {
      if (inspected.hasLocalContent) {
        yield* removeMemoryUri(config, ov, inspected.uri, dryRun);
        messages.push(`${dryRun ? 'Would accept' : 'Accepted'} shared deletion for ${shownPath(inspected.uri)}.`);
      } else {
        messages.push(
          `Shared deletion ${dryRun ? 'is' : 'was'} already reflected in native canonical store for ${shownPath(inspected.uri)}.`,
        );
      }
    } else {
      if (!takeSharedPlan) throw ShareOperationError.make({message: `Cannot take shared for ${inspected.id}.`});
      if (takeSharedPlan.writeWorktree) {
        yield* writeSharedConflictFile(conflict.team, inspected, takeSharedPlan.acceptedContent, dryRun);
      }
      yield* ensureSharedDirectoryChain(config, ov, inspected.uri, dryRun);
      yield* writeMemoryFileChecked(
        config,
        ov,
        inspected.uri,
        takeSharedPlan.acceptedContent,
        inspected.hasLocalContent ? 'replace' : 'create',
        dryRun,
        // The user chose another memory, so only the text that the backup has may be replaced.
        inspected.identityConflict === 'changed' && inspected.localContent !== undefined
          ? verifySharedMemoryContentUnchanged(config, inspected.uri, inspected.localContent)
          : verifySharedMemoryIdentityContinuity(config, inspected.uri, takeSharedPlan.acceptedContent),
      );
      if (takeSharedPlan.publishIdentityRepair) {
        gitMessages.push(
          ...(yield* publishShareGitChange(
            conflict.team.config.worktree,
            inspected.relativePath,
            `share: repair identity ${inspected.relativePath}`,
            {
              dryRun,
              push: options.push,
            },
          )),
        );
      }
      messages.push(`${dryRun ? 'Would accept' : 'Accepted'} shared file content for ${shownPath(inspected.uri)}.`);
    }
  } else {
    const content = yield* conflictResolutionContent(inspected, take, fromFile, mergedContent);
    if (inspected.localContent !== undefined) {
      assertSharedMemoryIdentityContinuity(inspected.uri, inspected.localContent, content);
    }
    yield* writeSharedConflictFile(conflict.team, inspected, content, dryRun);
    yield* ensureSharedDirectoryChain(config, ov, inspected.uri, dryRun);
    yield* writeMemoryFileChecked(
      config,
      ov,
      inspected.uri,
      content,
      inspected.hasLocalContent ? 'replace' : 'create',
      dryRun,
      verifySharedMemoryIdentityContinuity(config, inspected.uri, content),
    );
    const message = options.message ?? `share: resolve ${inspected.relativePath}`;
    gitMessages.push(
      ...(yield* publishShareGitChange(conflict.team.config.worktree, inspected.relativePath, message, {
        dryRun,
        push: options.push,
      })),
    );
    messages.push(
      take === 'local'
        ? `${dryRun ? 'Would publish' : 'Published'} local native canonical store content for ${shownPath(inspected.uri)}.`
        : `${dryRun ? 'Would apply' : 'Applied'} merged content for ${shownPath(inspected.uri)}.`,
    );
  }

  if (!dryRun) {
    yield* clearPendingShareConflict(config, conflict.team.name, inspected.relativePath);
  }
  return {backupPath, gitMessages, id: inspected.id, messages, team: inspected.team, uri: inspected.uri};
});

const BLOBS_OF_CHANGE = /^:+(?:\d{6} )+((?:[0-9a-f]+ )+)/gmu;

/**
 * True when the store has a text that the shared file had before its present one: a sync did not finish, and to publish
 * the text would undo every later change.
 */
const isEarlierVersion = Effect.fn('share.isEarlierVersion')(function* (
  {config: {worktree}}: ResolvedTeam,
  {identityConflict, localContent, relativePath, sharedContent, status, uri}: InspectedShareConflict,
) {
  // A sync can refuse a shared file that cannot be read or has another identity, and the local copy can repair it.
  if (localContent === undefined || identityConflict !== undefined) return false;
  if (sharedContent === undefined && status !== 'removed') return false;
  if (sharedContent !== undefined && sharedMemoryContentsEquivalent(localContent, sharedContent)) return false;
  return yield* isGitVersion(worktree, uri, relativePath, localContent);
});

/**
 * True when Git had this text at the path, so the text has no edit that Git does not know. Git tells it, because no
 * record knows which version the store has.
 */
export const isGitVersion = Effect.fn('share.isGitVersion')(function* (
  worktree: string,
  uri: string,
  relativePath: string,
  localContent: string,
) {
  const log = yield* gitRequired(worktree, [
    ...GIT_LOG_CONFIG,
    'log',
    '-m',
    '--full-history',
    '--format=',
    '--raw',
    '--no-renames',
    '--no-abbrev',
    '--no-ext-diff',
    'HEAD',
    // Also an own version that a rebase merged with the shared one.
    '--reflog',
    '--',
    `:(top,literal)${relativePath}`,
  ]);
  const blobs = [
    ...new Set(
      EffectArray.flatMap([...EffectString.matchAll(BLOBS_OF_CHANGE)(log)], ([, ids = '']) =>
        EffectArray.filter(EffectString.split(' ')(ids), id => /[1-9a-f]/u.test(id)),
      ),
    ),
  ];
  if (blobs.length === 0) return false;
  const {stdout} = yield* runBinaryCommandEffect('git', ['-C', worktree, 'cat-file', '--batch'], {
    input: new TextEncoder().encode(`${EffectArray.join(blobs, '\n')}\n`),
    maxOutputBytes: SHARE_GIT_MAX_BLOB_BYTES,
  });
  const contents = parseCatFileBatch(stdout, blobs);
  if (contents === undefined)
    return yield* ShareOperationError.make({message: `Git could not read the versions of ${shownPath(relativePath)}.`});
  const decoder = new TextDecoder();
  for (const content of contents.values()) {
    const version = yield* Effect.option(prepareSharedInboundContentEffect(uri, decoder.decode(content)));
    if (EffectOption.isSome(version) && sharedMemoryContentsEquivalent(localContent, version.value)) return true;
  }
  return false;
});

/** A resolution commits and pushes, so it needs a branch that no Git operation and no sync still has to change. */
const assertGitIsSettled = Effect.fn('share.assertGitIsSettled')(function* ({config, name}: ResolvedTeam) {
  const {worktree} = config;
  const sync = `\`threadnote share sync --team ${name}\``;
  if (yield* isShareGitOperationInProgress(yield* requiredExecutable('git'), worktree))
    return yield* ShareOperationError.make({
      message: `Shared team "${name}" has an unfinished Git operation in ${worktree}, so no conflict can be resolved here. ${yield* openRebaseSteps(worktree, name)}`,
    });
  // Only the remote. The caller refused a local choice for a read-only team, and an identity repair checks the access later.
  yield* assertShareWrite(worktree, {changesShare: false});
  const {head, tip} = yield* shareBranches({worktree});
  if (head === undefined || tip === undefined) return;
  const counts = yield* gitRequired(worktree, ['rev-list', '--left-right', '--count', `${head}...${tip}`]);
  if (!EffectArray.some(EffectString.split(/\s+/u)(EffectString.trim(counts)), count => count === '0'))
    return yield* ShareOperationError.make({
      message: `The local branch and the remote of shared team "${name}" both have new commits, so no conflict can be resolved here. Run ${sync} first. If it reports a Git conflict, it names the steps.`,
    });
});

interface TakeSharedPlan {
  readonly acceptedContent: string;
  readonly publishIdentityRepair: boolean;
  readonly writeWorktree: boolean;
}

export function shareConflictRevision(conflict: InspectedShareConflict) {
  return sha256Hex(
    JSON.stringify([
      conflict.id,
      conflict.uri,
      conflict.status,
      conflict.reason,
      conflict.localContent ?? null,
      conflict.sharedContent ?? null,
      conflict.previousContent ?? null,
    ]),
  );
}

const prepareTakeSharedPlan = Effect.fn('share.prepareTakeSharedPlan')(function* (
  config: ShareRuntime,
  team: ResolvedTeam,
  conflict: InspectedShareConflict,
  push: boolean | undefined,
) {
  if (conflict.sharedContent === undefined) {
    throw ShareOperationError.make({message: `Cannot take shared for ${conflict.id}: ${conflict.reason}.`});
  }
  if (conflict.identityConflict === 'changed') {
    const memoryId = parseMemoryDocument(conflict.uri, conflict.sharedContent)?.metadata.memoryId;
    if (memoryId !== undefined) yield* assertSharedMemoryIdentityAvailable(config, team, conflict.uri, memoryId);
    return {
      acceptedContent: conflict.sharedContent,
      publishIdentityRepair: false,
      writeWorktree: false,
    } satisfies TakeSharedPlan;
  }
  reconcileMissingSharedMemoryIdentity(
    conflict.uri,
    conflict.localContent,
    conflict.sharedContent,
    conflict.previousContent,
  );
  const establishedMemoryId = establishedSharedMemoryIdentity(
    conflict.uri,
    conflict.localContent,
    conflict.previousContent,
  );
  if (establishedMemoryId === undefined) {
    return {
      acceptedContent: conflict.sharedContent,
      publishIdentityRepair: false,
      writeWorktree: false,
    } satisfies TakeSharedPlan;
  }
  const headRawContent = yield* gitFileContent(team.config.worktree, 'HEAD', conflict.relativePath);
  if (headRawContent === undefined) {
    throw ShareOperationError.make({
      message: `Cannot verify committed shared content for ${conflict.id}. Sync the shared worktree and retry.`,
    });
  }
  const headContent = yield* prepareSharedInboundContentEffect(conflict.uri, headRawContent);
  const acceptedContent = reconcileMissingSharedMemoryIdentity(
    conflict.uri,
    conflict.localContent,
    headContent,
    conflict.previousContent,
  );
  const repairsHead = !sharedMemoryContentsEquivalent(headContent, acceptedContent);
  const ahead =
    push === false
      ? 0
      : Number.parseInt(
          (yield* gitOutput(team.config.worktree, ['rev-list', '--count', '@{u}..HEAD'], false)) ?? '',
          10,
        );
  if (push !== false && !Number.isSafeInteger(ahead)) {
    throw ShareOperationError.make({
      message: `Cannot verify unpublished shared commits for ${conflict.id}. Inspect the shared worktree upstream and retry.`,
    });
  }
  const upstreamState =
    !repairsHead && ahead > 0 ? yield* classifyUpstreamIdentityRepair(team, conflict, acceptedContent) : undefined;
  if (upstreamState === 'divergent') {
    throw ShareOperationError.make({
      message: `Refusing shared identity repair for ${conflict.id}: upstream content diverged from the unpublished local repair. Sync or rebase the shared worktree and inspect the conflict again.`,
    });
  }
  const publishIdentityRepair = repairsHead || upstreamState === 'exact-repair-needed';
  if (publishIdentityRepair) {
    assertShareTeamWritable(team, 'repair shared memory identity');
  }
  yield* assertSharedWorktreeFileReady(
    team.config.worktree,
    conflict.relativePath,
    headContent,
    false,
    sharedMemoryContentsEquivalent,
    {
      allowCleanTrackedReplacement: true,
      changesShare: publishIdentityRepair,
      exactRetryContent: acceptedContent,
      push,
    },
  );
  if (publishIdentityRepair) {
    yield* assertSharedMemoryIdentityAvailable(config, team, conflict.uri, establishedMemoryId);
  }
  return {
    acceptedContent,
    publishIdentityRepair,
    writeWorktree: !sharedMemoryContentsEquivalent(conflict.sharedContent, acceptedContent),
  } satisfies TakeSharedPlan;
});

type UpstreamIdentityRepairState = 'already-repaired' | 'divergent' | 'exact-repair-needed';

const classifyUpstreamIdentityRepair = Effect.fn('share.classifyUpstreamIdentityRepair')(function* (
  team: ResolvedTeam,
  conflict: InspectedShareConflict,
  acceptedContent: string,
) {
  const upstreamRawContent = yield* gitFileContent(team.config.worktree, '@{u}', conflict.relativePath);
  if (upstreamRawContent === undefined) {
    throw ShareOperationError.make({
      message: `Cannot verify unpublished shared identity repair for ${conflict.id}. Inspect the shared worktree upstream and retry.`,
    });
  }
  const upstreamContent = yield* prepareSharedInboundContentEffect(conflict.uri, upstreamRawContent);
  const reconciledUpstream = reconcileMissingSharedMemoryIdentity(
    conflict.uri,
    conflict.localContent,
    upstreamContent,
    conflict.previousContent,
  );
  if (sharedMemoryContentsEquivalent(upstreamContent, acceptedContent)) {
    return 'already-repaired' satisfies UpstreamIdentityRepairState;
  }
  if (
    sharedMemoryContentsEquivalent(acceptedContent, reconciledUpstream) &&
    !sharedMemoryContentsEquivalent(upstreamContent, reconciledUpstream)
  ) {
    return 'exact-repair-needed' satisfies UpstreamIdentityRepairState;
  }
  return 'divergent' satisfies UpstreamIdentityRepairState;
});

/** Neither the store nor Git may have this identity at another path of the team. */
export const assertSharedMemoryIdentityAvailable = Effect.fn('share.assertSharedMemoryIdentityAvailable')(function* (
  config: ShareRuntime,
  team: ResolvedTeam,
  uri: string,
  memoryId: string,
) {
  const scope = `threadnote://user/${uriSegment(config.user)}/memories/shared/${uriSegment(team.name)}/durable/projects`;
  const candidates = yield* loadRecallMemoryIdentities(config, {
    allowedUriScopes: [scope],
    memoryIds: [memoryId],
    validateNow: true,
  });
  if (
    EffectArray.some(
      candidates,
      candidate => candidate.memoryId === memoryId && (candidate.identityConflict === true || candidate.uri !== uri),
    )
  )
    return yield* ShareOperationError.make({
      message: `Refusing shared update for ${uri}: stable memory_id ${memoryId} is already owned or ambiguous in team ${team.name}.`,
    });
  yield* assertSharedGitIdentityAvailable(config, team, uri, memoryId);
});

const assertSharedGitIdentityAvailable = Effect.fn('share.assertSharedGitIdentityAvailable')(function* (
  config: ShareRuntime,
  team: ResolvedTeam,
  uri: string,
  memoryId: string,
) {
  const {worktree} = team.config;
  const listed = yield* gitRequired(
    worktree,
    ['grep', '--no-color', '-l', '-z', '--fixed-strings', '-e', memoryId, 'HEAD', '--', ...SHAREABLE_MEMORY_KIND_DIRS],
    {accepted: [1]},
  );
  for (const candidate of EffectArray.filter(EffectString.split('\0')(listed), Boolean)) {
    const relativePath = assertSafeShareRelativePath(EffectString.slice('HEAD:'.length)(candidate));
    if (!EffectString.endsWith('.md')(relativePath)) continue;
    const rawContent = yield* gitFileContent(worktree, 'HEAD', relativePath);
    if (rawContent === undefined) {
      return yield* ShareOperationError.make({
        message: `Cannot verify stable memory_id ownership for shared file ${shownPath(relativePath)}. Inspect the shared worktree and retry.`,
      });
    }
    const candidatePath = yield* pathJoin(worktree, ...EffectString.split('/')(relativePath));
    const candidateUri = yield* workfileToResourceUri(config, team.config, candidatePath);
    const record = parseMemoryDocument(candidateUri, rawContent);
    if (record?.metadata.status === 'active' && record.metadata.memoryId === memoryId && candidateUri !== uri) {
      return yield* ShareOperationError.make({
        message: `Refusing shared update for ${uri}: stable memory_id ${memoryId} is already owned by ${shownPath(candidateUri)} in team ${team.name}.`,
      });
    }
  }
});

const teamsForShareQuery = Effect.fn('share.teamsForShareQuery')(function* (
  config: ShareRuntime,
  teamName: string | undefined,
) {
  if (teamName) {
    return [yield* resolveTeam(config, teamName)];
  }
  const teams = yield* readTeamsFile(config);
  const entries = EffectRecord.toEntries(teams.teams);
  if (entries.length === 0) {
    throw ShareOperationError.make({message: 'No shared teams configured. Run: threadnote share init <remote-url>'});
  }
  return EffectArray.map(entries, ([name, team]) => ({config: team, name}));
});

const readPendingShareConflict = Effect.fn('share.readPendingShareConflict')(function* (
  config: ShareRuntime,
  reference: string,
  optionTeam: string | undefined,
) {
  const target = yield* parseShareConflictReference(config, reference, optionTeam);
  const state = autoShareState(config);
  yield* loadPendingReindexes(config, state);
  const pending = state.pendingReindexes.get(target.team.name) ?? [];
  const change = EffectOption.getOrUndefined(
    EffectArray.findFirst(pending, candidate => candidate.relativePath === target.relativePath),
  );
  if (!change) {
    const available = EffectArray.map(
      EffectArray.filter(
        pending,
        (__effectFilterValue: (typeof pending)[number], __effectFilterIndex: number) =>
          __effectFilterIndex in pending && isShareableMemoryPath(__effectFilterValue.relativePath),
      ),
      candidate => shownPath(conflictId(target.team.name, candidate.relativePath)),
    );
    throw ShareOperationError.make({
      message: EffectArray.join(
        [
          `No pending shared memory conflict found for ${shownPath(conflictId(target.team.name, target.relativePath))}.`,
          available.length > 0
            ? `Pending conflicts for this team:\n${EffectArray.join(
                EffectArray.map(available, id => `- ${id}`),
                '\n',
              )}`
            : `No pending conflicts for team "${target.team.name}".`,
        ],
        '\n',
      ),
    });
  }
  return {change: yield* normalizePendingChange(target.team, change), team: target.team};
});

const parseShareConflictReference = Effect.fn('share.parseShareConflictReference')(function* (
  config: ShareRuntime,
  reference: string,
  optionTeam: string | undefined,
) {
  const trimmed = Effect2.pipe(reference, EffectString.trim);
  if (!trimmed) {
    throw ShareOperationError.make({
      message: 'Provide a conflict id, relative path, or threadnote:// shared memory URI.',
    });
  }
  const canonicalReference = canonicalResourceInput(trimmed);
  if (canonicalReference) {
    const teamName = sharedTeamNameForUri(config, canonicalReference);
    if (!teamName) {
      throw ShareOperationError.make({message: `Shared memory URI does not include a configured team: ${trimmed}`});
    }
    const team = yield* resolveTeam(config, optionTeam ?? teamName);
    return {
      relativePath: assertSafeShareRelativePath(resourceUriToWorktreeRelative(config, canonicalReference, team.name)),
      team,
    };
  }
  const colon = Effect2.pipe(
    trimmed,
    EffectString.indexOf(':'),
    Effect2.Option.getOrElse(() => -1),
  );
  if (colon > 0 && !Effect2.pipe(trimmed, EffectString.slice(0, colon), EffectString.includes('/'))) {
    const team = yield* resolveTeam(config, optionTeam ?? Effect2.pipe(trimmed, EffectString.slice(0, colon)));
    return {relativePath: assertSafeShareRelativePath(Effect2.pipe(trimmed, EffectString.slice(colon + 1))), team};
  }
  const team = yield* resolveTeam(config, optionTeam);
  return {relativePath: assertSafeShareRelativePath(trimmed), team};
});

const normalizePendingChange = Effect.fn('share.normalizePendingChange')(function* (
  team: ResolvedTeam,
  change: ChangedFile,
) {
  const relativePath = assertSafeShareRelativePath(change.relativePath);
  return {
    ...change,
    path: yield* pathJoin(team.config.worktree, ...Effect2.pipe(relativePath, EffectString.split('/'))),
    relativePath,
  };
});

const buildShareConflictSummary = Effect.fn('share.buildShareConflictSummary')(function* (
  config: ShareRuntime,
  team: ResolvedTeam,
  change: ChangedFile,
) {
  const inspected = yield* inspectShareConflict(config, team, change);
  return {
    establishedMemoryId: inspected.establishedMemoryId,
    hasLocalContent: inspected.hasLocalContent,
    hasPreviousContent: inspected.hasPreviousContent,
    hasSharedContent: inspected.hasSharedContent,
    identityConflict: inspected.identityConflict,
    id: inspected.id,
    reason: inspected.reason,
    relativePath: inspected.relativePath,
    status: inspected.status,
    team: inspected.team,
    uri: inspected.uri,
  };
});

const inspectShareConflict = Effect.fn('share.inspectShareConflict')(function* (
  config: ShareRuntime,
  team: ResolvedTeam,
  change: ChangedFile,
) {
  const ov = NATIVE_RESOURCE_BACKEND;
  const uri = yield* workfileToResourceUri(config, team.config, change.path);
  const localContent = yield* readOptionalMemoryContent(config, ov, uri);
  const shared = yield* readOptionalSharedConflictContent(team.config.worktree, uri, change);
  const previous = yield* readOptionalPreviousConflictContent(team.config.worktree, uri, change);
  const establishedMemoryId = establishedSharedMemoryIdentity(uri, localContent, previous.content);
  const identityConflict =
    shared.content !== undefined
      ? sharedMemoryIdentityConflict(uri, localContent, shared.content, previous.content)?.kind
      : undefined;
  const identityIssue =
    shared.content !== undefined
      ? sharedMemoryIdentityConflict(uri, localContent, shared.content, previous.content)?.message
      : undefined;
  return {
    establishedMemoryId,
    hasLocalContent: localContent !== undefined,
    hasPreviousContent: previous.content !== undefined,
    hasSharedContent: shared.content !== undefined,
    identityConflict,
    id: conflictId(team.name, change.relativePath),
    localContent,
    previousContent: previous.content,
    reason:
      identityIssue ??
      shareConflictReason(change, localContent, shared.content, previous.content, shared.error, previous.error),
    relativePath: change.relativePath,
    sharedContent: shared.content,
    status: change.status,
    team: team.name,
    uri,
  };
});

const readOptionalSharedConflictContent = Effect.fn('share.readOptionalSharedConflictContent')(function* (
  worktree: string,
  uri: string,
  change: ChangedFile,
) {
  const result = yield* Effect.result(
    Effect.gen(function* () {
      if (change.status === 'removed' || !(yield* isShareFile(worktree, change.path))) {
        return {content: undefined, error: undefined};
      }
      return {content: yield* readSharedInboundFileContent(uri, worktree, change.path), error: undefined};
    }),
  );
  if (Result.isSuccess(result)) {
    return result.success;
  }
  const err = result.failure;
  return {content: undefined, error: err instanceof Error ? err.message : String(err)};
});

const readOptionalPreviousConflictContent = Effect.fn('share.readOptionalPreviousConflictContent')(function* (
  worktree: string,
  uri: string,
  change: ChangedFile,
) {
  const rawContent =
    change.previousContent ??
    (change.previousRevision
      ? yield* gitFileContent(worktree, change.previousRevision, change.relativePath)
      : undefined);
  if (rawContent === undefined) {
    return {content: undefined, error: undefined};
  }
  const result = yield* Effect.result(prepareSharedInboundContentEffect(uri, rawContent));
  if (Result.isSuccess(result)) {
    return {content: result.success, error: undefined};
  }
  const err = result.failure;
  return {content: undefined, error: err instanceof Error ? err.message : String(err)};
});

const readOptionalMemoryContent = Effect.fn('share.readOptionalMemoryContent')(function* (
  config: ShareRuntime,
  ov: string,
  uri: string,
) {
  if (!(yield* resourceExistsStrict(ov, config, uri))) {
    return undefined;
  }
  return yield* readMemoryContent(config, ov, uri, false);
});

function shareConflictReason(
  change: ChangedFile,
  localContent: string | undefined,
  sharedContent: string | undefined,
  previousContent: string | undefined,
  sharedError: string | undefined,
  previousError: string | undefined,
): string {
  if (sharedError) {
    return `shared file is not readable: ${sharedError}`;
  }
  if (previousError && change.status !== 'added') {
    return `previous shared content is not readable: ${previousError}`;
  }
  if (change.status === 'added') {
    if (localContent === undefined) {
      return 'shared file is pending ingestion into native canonical store';
    }
    if (sharedContent === undefined) {
      return 'shared file is missing or not readable';
    }
    return sharedMemoryContentsEquivalent(localContent, sharedContent)
      ? 'pending replay is already reflected in native canonical store'
      : 'local native canonical store content differs from the newly added shared file';
  }
  if (change.status === 'modified') {
    if (localContent === undefined) {
      return 'native canonical store resource is missing while a shared update is pending';
    }
    if (previousContent === undefined) {
      return 'previous shared content is unavailable, so local edits cannot be distinguished from upstream edits';
    }
    return sharedMemoryContentsEquivalent(localContent, previousContent)
      ? 'shared update is pending ingestion into native canonical store'
      : 'local native canonical store content differs from the previous shared version';
  }
  if (localContent === undefined) {
    return 'shared deletion is already reflected in native canonical store';
  }
  if (previousContent === undefined) {
    return 'previous shared content is unavailable, so local deletion cannot be verified safely';
  }
  return sharedMemoryContentsEquivalent(localContent, previousContent)
    ? 'shared deletion is pending removal from native canonical store'
    : 'local native canonical store content differs from the deleted shared version';
}

const conflictResolutionContent = Effect.fn('share.conflictResolutionContent')(function* (
  conflict: InspectedShareConflict,
  take: ShareConflictTake | undefined,
  fromFile: string | undefined,
  mergedContent: string | undefined,
) {
  const raw =
    fromFile !== undefined
      ? yield* readFile(yield* expandPath(fromFile), 'utf8')
      : mergedContent !== undefined
        ? mergedContent
        : take === 'local'
          ? conflict.localContent
          : undefined;
  if (raw === undefined) {
    throw ShareOperationError.make({
      message: `Cannot resolve ${conflict.id}: local native canonical store content is unavailable.`,
    });
  }
  const rawCitationBlocker = memoryCodeCitationContentSharingBlocker(conflict.uri, raw);
  const scrub = applyPublicationScrubber(stripPersonalProvenanceForSharedPublication(raw), {redact: false});
  if (scrub.blocker) {
    throw ShareOperationError.make({
      message: `Refusing to resolve ${conflict.id}: possible ${scrub.blocker}. Strip the sensitive value before writing it to shared memory.`,
    });
  }
  const citationBlocker = rawCitationBlocker ?? memoryCodeCitationContentSharingBlocker(conflict.uri, scrub.cleaned);
  if (citationBlocker) {
    throw ShareOperationError.make({
      message: `Refusing to resolve ${conflict.id}: ${memoryCodeCitationSharingBlockerMessage(citationBlocker)}.`,
    });
  }
  return scrub.cleaned;
});

const writeSharedConflictFile = Effect.fn('share.writeSharedConflictFile')(function* (
  team: ResolvedTeam,
  conflict: InspectedShareConflict,
  content: string,
  dryRun: boolean,
) {
  const filePath = yield* pathJoin(team.config.worktree, conflict.relativePath);
  if (dryRun) {
    yield* Console.log(`Would write shared file: ${yield* portablePath(filePath)}`);
    return;
  }
  yield* writeSharedWorktreeFile(team.config.worktree, conflict.relativePath, content);
});

const makeBackupDirectory = Effect.fn('share.makeBackupDirectory')(function* (
  config: ShareRuntime,
  team: string,
  relativePath: string,
  time = safeTimestamp(),
) {
  const directory = yield* pathJoin(
    config.agentContextHome,
    'share',
    'conflict-backups',
    time,
    team,
    ...EffectString.split('/')(relativePath),
  );
  yield* mkdir(directory, {recursive: true});
  return directory;
});

const backupShareConflict = Effect.fn('share.backupShareConflict')(function* (
  config: ShareRuntime,
  conflict: InspectedShareConflict,
) {
  const backupDir = yield* makeBackupDirectory(config, conflict.team, conflict.relativePath);
  const metadata = {
    id: conflict.id,
    reason: conflict.reason,
    relativePath: conflict.relativePath,
    status: conflict.status,
    team: conflict.team,
    uri: conflict.uri,
  };
  yield* writeFile(yield* pathJoin(backupDir, 'metadata.json'), `${JSON.stringify(metadata, undefined, 2)}\n`, 'utf8');
  if (conflict.localContent !== undefined) {
    yield* writeFile(yield* pathJoin(backupDir, 'local.md'), conflict.localContent, 'utf8');
  }
  if (conflict.sharedContent !== undefined) {
    yield* writeFile(yield* pathJoin(backupDir, 'shared.md'), conflict.sharedContent, 'utf8');
  }
  if (conflict.previousContent !== undefined) {
    yield* writeFile(yield* pathJoin(backupDir, 'previous.md'), conflict.previousContent, 'utf8');
  }
  return backupDir;
});

/** Keeps the old text of a file that a sync removes or replaces. Returns its folder. */
export const backUpRewrittenFile = Effect.fn('share.backUpRewrittenFile')(function* (
  config: ShareRuntime,
  team: string,
  relativePath: string,
  content: string | Uint8Array,
  time?: string,
) {
  const directory = yield* makeBackupDirectory(config, team, relativePath, time);
  yield* writeFile(yield* pathJoin(directory, 'previous.md'), content, 'utf8');
  return directory;
});

/**
 * Copies the changed files of the clone before an automatic sync takes them back from Git, except a text that the team
 * purged. A text of HEAD is no edit: Git can list its file each time, for example for its mode or for the case of its
 * name. Records the folder for the user, also when the sync then stops, and returns it when there is a copy.
 */
export const backUpHandEdits = Effect.fn('share.backUpHandEdits')(function* (
  config: ShareRuntime,
  {config: {worktree}, name}: ResolvedTeam,
  files: readonly string[],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const time = safeTimestamp();
  const folder = yield* portablePath(path.join(config.agentContextHome, 'share', 'conflict-backups', time, name));
  const tree = yield* gitRequired(worktree, ['ls-tree', '-r', 'HEAD']);
  const purges = yield* readSharePurgeTombstones(worktree);
  const copies = yield* Effect.filter(files, file =>
    Effect.gen(function* () {
      const source = path.join(worktree, file);
      if (!(yield* isShareFile(worktree, source))) return false;
      const blob = EffectString.trim(yield* gitRequired(worktree, ['hash-object', '--', file]));
      const content = yield* fs.readFile(source);
      if (EffectString.includes(` ${blob}\t`)(tree)) return false;
      if (isSharePurgedText(purges, 'threadnote://share/memory.md', content)) return false;
      yield* backUpRewrittenFile(config, name, file, content, time);
      return true;
    }),
  );
  if (copies.length === 0) return undefined;
  const earlier = yield* readShareReport(config, name, 'replaced');
  yield* recordShareSyncNotices(
    config,
    new Map([[reportKey(name, 'replaced'), EffectArray.join([folder, ...earlier], '\n')]]),
  );
  return folder;
});

/**
 * Copies the files that `share remove` deletes, except a text that the team purged. A later purge cleans the copies,
 * because they have the layout of the other backups.
 */
export const backUpTeamFiles = Effect.fn('share.backUpTeamFiles')(function* (
  config: ShareRuntime,
  team: ResolvedTeam,
  {dryRun = false, keepFiles = false}: ShareRemoveOptions,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const purges = yield* readSharePurgeTombstones(team.config.worktree);
  const backups = path.join(config.agentContextHome, 'share', 'conflict-backups');
  const directory = path.join(backups, safeTimestamp(), team.name);
  const notes = path.join(yield* localUserMemoriesRoot(config), SHARED_SEGMENT, team.name);
  let files = 0;
  for (const root of keepFiles ? [notes] : [notes, team.config.worktree]) {
    const folders = (yield* fs.exists(root)) ? [root] : [];
    for (let folder = folders.pop(); folder !== undefined; folder = folders.pop())
      for (const name of yield* fs.readDirectory(folder)) {
        const file = path.join(folder, name);
        if (isSystemMemoryName(name)) continue;
        // Not `stat`: a person who pushes to the share can put a link in it.
        const {type} = yield* fs.lstat(file);
        if (type === 'Directory') folders.push(file);
        if (type !== 'File') continue;
        const content = yield* fs.readFile(file);
        if (isSharePurgedText(purges, 'threadnote://share/memory.md', content)) continue;
        files += 1;
        if (dryRun) continue;
        const copy = path.join(directory, path.relative(root, file));
        yield* fs.makeDirectory(copy, {recursive: true});
        yield* fs.writeFile(path.join(copy, root === notes ? 'local.md' : 'shared.md'), content);
      }
  }
  if (files > 0)
    yield* Console.log(
      `${dryRun ? 'Would keep' : 'Kept'} a copy of ${files} file(s) of shared team "${team.name}" in ${yield* portablePath(dryRun ? backups : directory)}, because Git cannot show here that all notes are pushed. Delete the copy when you do not need it.`,
    );
});

const clearPendingShareConflict = Effect.fn('share.clearPendingShareConflict')(function* (
  config: ShareRuntime,
  teamName: string,
  relativePath: string,
) {
  const state = autoShareState(config);
  yield* loadPendingReindexes(config, state);
  const pending = state.pendingReindexes.get(teamName) ?? [];
  const remaining = EffectArray.filter(pending, change => change.relativePath !== relativePath);
  if (remaining.length > 0) {
    state.pendingReindexes.set(teamName, remaining);
  } else {
    state.pendingReindexes.delete(teamName);
  }
  yield* writePendingReindexes(config, state);
});

function conflictId(team: string, relativePath: string): string {
  return `${team}:${relativePath}`;
}

function shareConflictResolutionGuidance(conflict: ShareConflictSummary): readonly string[] {
  return [
    ...(shareConflictCanTakeShared(conflict) ? [`threadnote share conflict resolve ${conflict.id} --take shared`] : []),
    `threadnote share conflict resolve ${conflict.id} --take local`,
    `threadnote share conflict resolve ${conflict.id} --from-file merged.md`,
  ];
}

function shareConflictCanTakeShared(conflict: Pick<ShareConflictSummary, 'hasSharedContent' | 'status'>): boolean {
  return conflict.status === 'removed' || conflict.hasSharedContent;
}

function formatShareConflictNextSteps(teamName: string, conflicts: readonly ShareConflictSummary[]): string {
  const entries = EffectArray.map(conflicts, conflict => ({
    conflict,
    id: shownPath(conflictId(teamName, conflict.relativePath)),
  }));
  const ids = EffectArray.map(entries, ({id}) => id);
  if (ids.length === 0) {
    return `Run \`threadnote share conflicts --team ${teamName}\` to inspect pending reindexes.`;
  }
  return EffectArray.join(
    [
      `Resolve pending shared memory conflicts with:`,
      `  threadnote share conflicts --team ${teamName}`,
      ...EffectArray.flatMap(entries, ({conflict, id}) => [
        `  threadnote share conflict show ${id}`,
        ...(shareConflictCanTakeShared(conflict) ? [`  threadnote share conflict resolve ${id} --take shared`] : []),
        `  threadnote share conflict resolve ${id} --take local`,
        `  threadnote share conflict resolve ${id} --from-file merged.md`,
      ]),
    ],
    '\n',
  );
}

function formatShareConflictDiff(conflict: InspectedShareConflict): string {
  const parts: string[] = [];
  if (conflict.previousContent !== undefined) {
    parts.push(
      formatTwoWayDiff(
        'previous shared',
        conflict.previousContent,
        'local native canonical store',
        conflict.localContent,
      ),
    );
  }
  parts.push(
    formatTwoWayDiff('local native canonical store', conflict.localContent, 'shared file', conflict.sharedContent),
  );
  return EffectArray.join(parts, '\n\n');
}

function formatTwoWayDiff(
  leftLabel: string,
  leftContent: string | undefined,
  rightLabel: string,
  rightContent: string | undefined,
): string {
  if (leftContent === undefined && rightContent === undefined) {
    return `${leftLabel} and ${rightLabel} are both unavailable.`;
  }
  if (leftContent === rightContent) {
    return `${leftLabel} and ${rightLabel} are identical.`;
  }
  const leftLines = splitDiffLines(leftContent);
  const rightLines = splitDiffLines(rightContent);
  const lines = [`--- ${leftLabel}`, `+++ ${rightLabel}`];
  for (const line of leftLines) {
    lines.push(`-${line}`);
  }
  for (const line of rightLines) {
    lines.push(`+${line}`);
  }
  return EffectArray.join(lines, '\n');
}

function splitDiffLines(content: string | undefined): readonly string[] {
  if (content === undefined) {
    return ['<missing>'];
  }
  const lines = Effect2.pipe(content, EffectString.split(/\n/));
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    return lines.slice(0, -1);
  }
  return lines;
}

export {
  conflictId,
  formatShareConflictNextSteps,
  normalizePendingChange,
  shareConflictCanTakeShared,
  teamsForShareQuery,
};
