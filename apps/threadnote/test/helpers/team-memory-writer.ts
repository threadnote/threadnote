import {
  Array as EffectArray,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Path,
  Predicate,
  String as EffectString,
} from 'effect';
import {expect} from 'vitest';
import type {CommandResult} from '@threadnote/platform/command';
import {loadRecallIndexData} from '@threadnote/recall/index';
import {EffectMcpServerRegistry} from '@threadnote/threadnote/effect/ai/mcp';
import {registerTeamMemoryTools} from '@threadnote/threadnote/mcp/server/index';
import {CHANGE_FEED_PREFIX, decodeChangeFeedRecord} from '@threadnote/threadnote/team_memory_server/change_feed';
import {teamMemoryScope} from '@threadnote/threadnote/team_memory_server/access';
import {DEFAULT_TEAM_MEMORY_LIMITS, makeTeamMemoryOnboarding} from '@threadnote/threadnote/team_memory_server/config';
import {makeTeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import type {TeamMemoryObjectStore} from '@threadnote/threadnote/team_memory_server/object_store';
import {
  makeTeamMemoryRecallGate,
  teamMemoryToolHandlerWrapper,
} from '@threadnote/threadnote/team_memory_server/recall_gate';
import {
  startTeamMemoryWriterRole,
  type TeamMemoryWriterRole,
  type TeamMemoryWriterRoleOptions,
} from '@threadnote/threadnote/team_memory_server/recovery';
import {makeDefaultShareGitRunner, type ShareGitRunner} from '@threadnote/threadnote/team_memory_server/write_pipeline';
import {runCommand} from '@threadnote/threadnote/utils';
import {gatewayRequestContext, gitResult} from './team-memory-server.js';

export const USER = 'recovery-user';
export const ROOT = `threadnote://user/${USER}/memories/shared/docs`;
export const SHARE = 'docs';
export const PROJECT = 'mobile-app';
export const SEED =
  'MEMORY\nkind: durable\nstatus: active\nproject: mobile-app\ntopic: release-train\nmemory_id: tn_mobile_release_train\n\nThe mobile release train leaves every Thursday at noon.\n';

export const structured = (
  result: {readonly structuredContent?: unknown} | undefined,
): Readonly<Record<string, unknown>> => (Predicate.isObject(result?.structuredContent) ? result.structuredContent : {});

/** Polls a live condition every 100 ms, at most 60 seconds. */
export const eventually = <E, R>(what: string, check: Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 600; attempt += 1) {
      if (yield* check) return;
      yield* Effect.sleep(Duration.millis(100));
    }
    return yield* Effect.die(new Error(`Timed out waiting for ${what}`));
  });

/** A push that a test answers itself, or `undefined` to let Git run it. */
export type PushHook = (args: readonly string[], worktree: string) => Effect.Effect<CommandResult | undefined>;

/** Lets Git run the push. */
export const noAnswer = Effect.as(Effect.void, undefined);

/** The fetch at the end of a refresh, which reads only the proposal branches. */
const isProposalFetch = (args: readonly string[]) =>
  args.at(-2) === 'origin' && EffectString.includes('refs/heads/threadnote/proposal/')(args.at(-1) ?? '');

/**
 * A share Git runner that counts fetches, records every push, and can hold every push, as a lost network would.
 * `onPush` runs before each push and can answer it.
 */
export const makeControlledGit = Effect.gen(function* () {
  const real = yield* makeDefaultShareGitRunner();
  const state: {
    blockPush: boolean;
    /** The fetches that read the share branch: one for each refresh. */
    fetches: number;
    onFetch: Effect.Effect<void>;
    onPush: PushHook | undefined;
    /** Answers any command before it runs, or lets it run. Any answer makes a command that gives bytes fail. */
    onRun: PushHook | undefined;
    readonly pushes: string[];
  } = {
    blockPush: false,
    fetches: 0,
    onFetch: Effect.void,
    onPush: undefined,
    onRun: undefined,
    pushes: [],
  };
  const runner: ShareGitRunner = {
    ...real,
    run: (worktree, args, input) =>
      Effect.gen(function* () {
        const instead = yield* state.onRun?.(args, worktree) ?? noAnswer;
        if (instead !== undefined) return instead;
        if (args[0] === 'fetch') {
          if (!isProposalFetch(args)) state.fetches += 1;
          yield* state.onFetch;
        }
        if (args[0] === 'push') {
          state.pushes.push(EffectArray.join(args, ' '));
          const answer = yield* state.onPush?.(args, worktree) ?? noAnswer;
          if (answer !== undefined) return answer;
          if (state.blockPush) return gitResult('', 1, 'fatal: unable to access remote: Could not resolve host');
        }
        return yield* real.run(worktree, args, input);
      }),
    runBytes: (worktree, args, input, options) =>
      Effect.gen(function* () {
        const instead = yield* state.onRun?.(args, worktree) ?? noAnswer;
        if (instead !== undefined) return yield* Effect.fail('injected-git-failure' as const);
        return yield* real.runBytes(worktree, args, input, options);
      }),
  };
  return {real, runner, state};
});

/** One writer role over its own data home, onboarded from the configured remote, with the team memory tools. */
export const startWriter = Effect.fnUntraced(function* (
  root: string,
  name: string,
  remote: string,
  objectStore: TeamMemoryObjectStore,
  git: ShareGitRunner,
  tuning: TeamMemoryWriterRoleOptions['tuning'] = {},
  otherShares: readonly {readonly id: string; readonly remote: string}[] = [],
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = path.join(root, name);
  yield* fs.makeDirectory(home, {recursive: true});
  const runtime = {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    manifestPath: path.join(home, 'seed-manifest.yaml'),
    user: USER,
  };
  const metrics = makeTeamMemoryMetrics();
  /** The remote of the test share in the config; the writer clones only the first one. */
  let configuredRemote = remote;
  const role: TeamMemoryWriterRole = yield* startTeamMemoryWriterRole({
    backoff: {initialMilliseconds: 100, maxMilliseconds: 400},
    batchWindowMilliseconds: 0,
    configuredRemote: share => Effect.sync(() => (share === SHARE ? configuredRemote : undefined)),
    git,
    metrics,
    objectStore,
    runtime,
    tuning,
  });
  yield* loadRecallIndexData(runtime, {includeInactive: false, validateNow: true});
  const config = {
    bearerTokenFile: 'token',
    limits: DEFAULT_TEAM_MEMORY_LIMITS,
    shares: EffectArray.map([{id: SHARE, remote}, ...otherShares], share => ({
      ...share,
      remoteProposals: true,
      remoteWrites: true,
    })),
  };
  const pass = yield* makeTeamMemoryOnboarding(runtime, role.onboarding);
  /** One onboarding pass; a share whose remote could not be cloned is tried again. */
  const onboard = Effect.gen(function* () {
    yield* Fiber.joinAll(yield* pass(config));
  });
  yield* onboard;
  expect(role.writer.hasShare(SHARE)).toBe(true);
  const registry = new EffectMcpServerRegistry(
    teamMemoryToolHandlerWrapper({
      deadlineSeconds: 50,
      metrics,
      recallGate: yield* makeTeamMemoryRecallGate({concurrency: 4, queue: 4}),
      stuckShares: role.writer.stuckShareNotices,
    }),
  );
  registerTeamMemoryTools(registry, runtime, {
    label: 'Team memory',
    resolve: identity => Effect.succeed(teamMemoryScope(config, USER, identity)),
    writer: role.writer,
  });
  const gateway = gatewayRequestContext(config);
  const remember = (
    kind: 'durable' | 'handoff',
    topic: string,
    text: string,
    share = SHARE,
    extra: Readonly<Record<string, unknown>> = {},
  ) =>
    Effect.map(
      registry.invokeTool(
        'remember_context',
        {
          kind,
          project: PROJECT,
          text,
          topic,
          ...(kind === 'durable' ? {share} : {}),
          ...extra,
        },
        gateway,
      ),
      structured,
    );
  /** A durable memory from a group token that only proposes. */
  const propose = (topic: string, text: string, extra: Readonly<Record<string, unknown>> = {}) =>
    Effect.map(
      registry.invokeTool(
        'remember_context',
        {kind: 'durable', project: PROJECT, share: SHARE, text, topic, ...extra},
        gatewayRequestContext(config, {}, {label: 'review', writes: 'propose'}),
      ),
      structured,
    );
  const read = (uri: string) => Effect.map(registry.invokeTool('read_context', {uri}, gateway), JSON.stringify);
  const status = (operationId: unknown) => Effect.map(role.writer.writeStatus(String(operationId)), structured);
  const recall = (query: string, extra: Readonly<Record<string, unknown>> = {}) =>
    Effect.map(registry.invokeTool('recall_context', {query, ...extra}, gateway), JSON.stringify);
  return {
    configureRemote: (changed: string) => {
      configuredRemote = changed;
    },
    home,
    metrics,
    onboard,
    propose,
    read,
    recall,
    remember,
    role,
    status,
    worktree: role.writer.purgeAccess.lane(SHARE)?.worktree ?? '',
  };
});

export const remoteHas = (remote: string, file: string) =>
  Effect.map(
    runCommand('git', ['-C', remote, 'cat-file', '-e', `main:${file}`], {allowFailure: true}),
    result => result.exitCode === 0,
  );

/** Waits until the change feed holds the record of a sequence. */
export const uploadedThrough = (role: TeamMemoryWriterRole, sequence: number) =>
  eventually(
    `change-feed record ${sequence}`,
    Effect.sync(() => role.feed.uploadedThrough() >= sequence),
  );

export const feedRecords = (objectStore: TeamMemoryObjectStore) =>
  Effect.gen(function* () {
    const keys = yield* objectStore.list(CHANGE_FEED_PREFIX);
    return EffectArray.flatMap(yield* Effect.forEach(keys, key => objectStore.get(key)), bytes => {
      const record = bytes === undefined ? undefined : decodeChangeFeedRecord(bytes);
      return record === undefined ? [] : [record];
    });
  });
