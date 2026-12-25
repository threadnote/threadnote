import {it as effectIt} from '@effect/vitest';
import type {CallToolResult} from '@modelcontextprotocol/sdk/types.js';
import {
  Array as EffectArray,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  FileSystem,
  Layer,
  Path,
  Predicate,
  Queue,
  String as EffectString,
  Record as EffectRecord,
} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {MEMORY_SCHEMA_VERSION} from '@threadnote/memory/code/citation';
import {EffectMcpServerRegistry} from '@threadnote/threadnote/effect/ai/mcp';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import type {SharedMemoryServerMode} from '@threadnote/threadnote/effect/share/lock';
import {writeCursorCloudSharedMemory} from '@threadnote/threadnote/mcp/server/memory';
import {registerMemoryWriteStatusTool} from '@threadnote/threadnote/mcp/server/store';
import {ShareOperationError} from '@threadnote/threadnote/share/core';
import {ResourceStore} from '@threadnote/store/resource-store';
import {teamMemoryScope} from '@threadnote/threadnote/team_memory_server/access';
import {
  DEFAULT_TEAM_MEMORY_LIMITS,
  type TeamMemoryPerson,
  teamMemoryPersonIdentity,
} from '@threadnote/threadnote/team_memory_server/config';
import {registerTeamMemoryTools} from '@threadnote/threadnote/mcp/server/index';
import {makeTeamMemoryMetrics, type TeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {TEAM_MEMORY_STORE_SYNC_PATH} from '@threadnote/threadnote/team_memory_server/reconcile';
import {DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS} from '@threadnote/threadnote/team_memory_server/refresh_queue';
import {makeTeamMemoryWriteJournal} from '@threadnote/threadnote/team_memory_server/write_journal';
import {
  classifyPushFailure,
  makeTeamMemoryWriter,
  type PushBackoffSleep,
  type ShareGitRunner,
} from '@threadnote/threadnote/team_memory_server/write_pipeline';
import {TEAM_MEMORY_INDEX_PENDING_GUIDANCE} from '@threadnote/threadnote/team_memory_server/recall_gate';
import {runCommand} from '@threadnote/threadnote/utils';
import {TestSystemInfoLayer} from '../helpers/system-layer.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {
  fakeSharedWrite,
  gatewayRequestContext,
  gitResult,
  makeScriptedShareGit,
  scriptedSha,
} from '../helpers/team-memory-server.js';

const USER = 'pipeline-user';
const SHARES = ['docs', 'mobile'] as const;

const runtimeFor = (home: string) => ({
  account: 'local',
  agentContextHome: home,
  agentId: 'threadnote',
  manifestPath: `${home}/manifest.yaml`,
  user: USER,
});

/** A data home with one worktree directory per share and one memory file in each. */
const makeHome = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-pipeline-'});
  const worktrees: Record<string, string> = {};
  for (const share of SHARES) {
    const worktree = path.join(home, 'shared', share);
    yield* fs.makeDirectory(path.join(worktree, 'durable', 'projects', 'demo'), {recursive: true});
    worktrees[share] = worktree;
  }
  return {home, worktrees};
});

/** Makes each worktree a Git repository and writes the share registry, which a real shared write reads. */
const registerShares = Effect.fnUntraced(function* (home: string, worktrees: Readonly<Record<string, string>>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const teams: Record<string, unknown> = {};
  for (const [name, worktree] of EffectRecord.toEntries(worktrees)) {
    yield* runCommand('git', ['init', '-b', 'main', worktree]);
    teams[name] = {
      access: 'read-write',
      addedAt: '2026-12-01T00:00:00.000Z',
      gitdir: path.join(worktree, '.git'),
      name,
      remote: `git@example.test:team/${name}.git`,
      worktree,
    };
  }
  yield* fs.makeDirectory(path.join(home, 'share'), {recursive: true});
  yield* fs.writeFileString(path.join(home, 'share', 'teams.json'), JSON.stringify({teams, version: 1}));
});

const startWriter = Effect.fnUntraced(function* (
  git: ShareGitRunner,
  metrics: TeamMemoryMetrics = makeTeamMemoryMetrics(),
  backoffSleep?: PushBackoffSleep,
) {
  const {home, worktrees} = yield* makeHome();
  const writer = yield* makeTeamMemoryWriter({
    ...(backoffSleep === undefined ? {} : {backoffSleep}),
    batchWindowMilliseconds: 0,
    git,
    // The fake writes never touch the store, so the recall index has nothing to follow.
    indexUpdate: () => Effect.succeed({state: 'current' as const}),
    metrics,
    runtime: runtimeFor(home),
    shares: EffectArray.map(SHARES, id => ({id, worktree: worktrees[id]})),
  });
  return {home, metrics, worktrees, writer};
});

const rootOf = (share: string) => `threadnote://user/${USER}/memories/shared/${share}`;

const write = (
  writer: Effect.Success<ReturnType<typeof makeTeamMemoryWriter>>,
  worktrees: Record<string, string>,
  share: string,
  topic: string,
) => writer.writeDurable(share, undefined, fakeSharedWrite(worktrees[share], topic, rootOf(share)));

const structured = (result: {readonly structuredContent?: unknown}): Readonly<Record<string, unknown>> =>
  Predicate.isObject(result.structuredContent) ? result.structuredContent : {};

const never = Effect.never;
const ok = Effect.succeed(gitResult('', 0));
const fails = (stderr: string) => Effect.succeed(gitResult('', 1, stderr));

/**
 * Waits until a condition holds, without moving the test clock. The pipeline fibers do real file I/O for the journal
 * and the fsync, so the check runs again after a short live wait, at most 1000 times.
 */
const until = <E, R>(what: string, check: Effect.Effect<boolean, E, R>) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      if (yield* check) return;
      yield* TestClock.withLive(Effect.sleep('5 millis'));
    }
    return yield* Effect.die(new Error(`Timed out waiting for ${what}`));
  });

/** One push backoff that the lane waits in: its length, and the signal that ends it. */
interface Backoff {
  readonly milliseconds: number;
  readonly done: Deferred.Deferred<void>;
}

/**
 * Backoff waits that the test controls: the lane offers each wait once it waits, and the wait ends only when the
 * test moves the test clock by its length and completes it, so no live time is needed.
 */
const makeBackoffs = Effect.map(Queue.unbounded<Backoff>(), queue => ({
  sleep: (_share: string, milliseconds: number) =>
    Effect.gen(function* () {
      const done = yield* Deferred.make<void>();
      yield* Queue.offer(queue, {done, milliseconds});
      yield* Deferred.await(done);
    }),
  next: Queue.take(queue),
  /** Ends a backoff: moves the test clock by its length, then lets the lane go on. */
  end: (backoff: Backoff) =>
    Effect.andThen(TestClock.adjust(backoff.milliseconds), Deferred.succeed(backoff.done, undefined)),
}));

const stateOf = (writer: Effect.Success<ReturnType<typeof makeTeamMemoryWriter>>, operationId: string) =>
  Effect.map(writer.writeStatus(operationId), result => (result === undefined ? undefined : structured(result).state));

describe('team memory write pipeline', () => {
  effectIt.effect('a receipt waits for the fsync of the memory file and names a pending push', () =>
    Effect.gen(function* () {
      const real = yield* FileSystem.FileSystem;
      const gate = yield* Deferred.make<void>();
      const opened = yield* Deferred.make<void>();
      const events: string[] = [];
      const fakeFile = (file: string): FileSystem.File => ({
        [FileSystem.FileTypeId]: FileSystem.FileTypeId,
        read: () => Effect.die('unused'),
        readAlloc: () => Effect.die('unused'),
        seek: () => Effect.die('unused'),
        stat: Effect.die('unused'),
        sync: Effect.andThen(
          Deferred.await(gate),
          Effect.sync(() => events.push(`fsync ${file}`)),
        ),
        truncate: () => Effect.die('unused'),
        write: () => Effect.die('unused'),
        writeAll: () => Effect.die('unused'),
      });
      const scripted = FileSystem.FileSystem.of({
        ...real,
        open: (file, options) =>
          EffectString.includes('/durable/projects/demo/cache.md.')(file) && options?.flag === 'r+'
            ? Effect.andThen(Deferred.succeed(opened, undefined), Effect.succeed(fakeFile(file)))
            : real.open(file, options),
      });
      const git = makeScriptedShareGit(() => never);
      const {writer, worktrees} = yield* Effect.provideService(
        startWriter(git.runner),
        FileSystem.FileSystem,
        scripted,
      );
      const receipt = yield* Effect.forkChild(
        Effect.provideService(write(writer, worktrees, 'docs', 'cache'), FileSystem.FileSystem, scripted),
      );
      yield* Deferred.await(opened);
      // The file is fsynced once, before its rename and the commit.
      expect(git.commits).toHaveLength(0);
      expect(receipt.pollUnsafe()).toBeUndefined();
      yield* Deferred.succeed(gate, undefined);
      const result = yield* Fiber.join(receipt);
      expect(events).toHaveLength(1);
      expect(events[0]).toContain(`fsync ${worktrees.docs}/durable/projects/demo/cache.md.`);
      expect(git.commits).toHaveLength(1);
      expect(structured(result)).toMatchObject({
        operationId: writer.journal.operationId(1),
        pushState: 'pending',
        sequence: 1,
        share: 'docs',
        shareHealth: 'healthy',
      });
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('the index update of a write that moved a memory covers the replaced URI too', () =>
    Effect.gen(function* () {
      const {home, worktrees} = yield* makeHome();
      const updates: (readonly string[])[] = [];
      const writer = yield* makeTeamMemoryWriter({
        batchWindowMilliseconds: 0,
        git: makeScriptedShareGit(() => ok).runner,
        indexUpdate: uris => Effect.sync(() => updates.push(uris)).pipe(Effect.as({state: 'current' as const})),
        metrics: makeTeamMemoryMetrics(),
        runtime: runtimeFor(home),
        shares: EffectArray.map(SHARES, id => ({id, worktree: worktrees[id]})),
      });
      const replaced = `${rootOf('docs')}/durable/projects/demo/old-cache.md`;
      const result = yield* writer.writeDurable(
        'docs',
        undefined,
        fakeSharedWrite(worktrees.docs, 'cache', rootOf('docs')),
        replaced,
      );
      expect(updates).toEqual([[structured(result).memoryUri, replaced]]);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a blocked index update gives server guidance, never a local repair command', () =>
    Effect.gen(function* () {
      const {home, worktrees} = yield* makeHome();
      const writer = yield* makeTeamMemoryWriter({
        batchWindowMilliseconds: 0,
        git: makeScriptedShareGit(() => ok).runner,
        indexUpdate: () => Effect.succeed({repair: 'threadnote repair', state: 'blocked' as const}),
        metrics: makeTeamMemoryMetrics(),
        runtime: runtimeFor(home),
        shares: EffectArray.map(SHARES, id => ({id, worktree: worktrees[id]})),
      });
      const result = yield* write(writer, worktrees, 'docs', 'cache');
      const text = JSON.stringify(result.content);
      expect(structured(result).recallReadiness).toBe('lexical-pending');
      expect(text).toContain(TEAM_MEMORY_INDEX_PENDING_GUIDANCE);
      expect(text).not.toContain('threadnote repair');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a write to a configured share that is still starting gets the retryable share-starting', () =>
    Effect.gen(function* () {
      const {writer, worktrees} = yield* startWriter(makeScriptedShareGit(() => ok).runner);
      const result = yield* writer.writeDurable(
        'ops',
        undefined,
        fakeSharedWrite(worktrees.docs, 'cache', rootOf('ops')),
      );
      expect(result).toMatchObject({
        isError: true,
        structuredContent: {failureCode: 'share-starting', retrySafe: true, share: 'ops', state: 'failed'},
      });
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a write that refuses a diverged worktree file gets worktree-diverged by its failure code', () =>
    Effect.gen(function* () {
      const git = makeScriptedShareGit(() => ok);
      const {writer} = yield* startWriter(git.runner);
      const refuse = (reason?: 'worktree-diverged') => (mode: SharedMemoryServerMode) =>
        mode
          .lock(Effect.fail(ShareOperationError.make({message: 'Refusing the write.', ...(reason ? {reason} : {})})))
          .pipe(
            Effect.catch(error =>
              Effect.succeed({content: [{type: 'text' as const, text: String(error)}], isError: true as const}),
            ),
          );
      const diverged = yield* writer.writeDurable('docs', undefined, refuse('worktree-diverged'));
      expect(diverged).toMatchObject({isError: true, structuredContent: {failureCode: 'worktree-diverged'}});
      // The recovery reads again and writes with the new hash; it never resends the content read before.
      expect(JSON.stringify(diverged.content)).toContain('Read the memory again');
      expect(yield* writer.writeDurable('docs', undefined, refuse())).toMatchObject({
        structuredContent: {failureCode: 'write-rejected'},
      });
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a blocked push, a burst and a stuck share do not delay a write to another share', () =>
    Effect.gen(function* () {
      const git = makeScriptedShareGit(worktree => (EffectString.endsWith('docs')(worktree) ? never : ok));
      const {writer, worktrees} = yield* startWriter(git.runner);
      yield* write(writer, worktrees, 'docs', 'first');
      yield* until(
        'the docs push',
        Effect.sync(() => git.pushes(worktrees.docs) === 1),
      );
      const burst = yield* Effect.forkChild(
        Effect.forEach(EffectArray.range(1, 20), index => write(writer, worktrees, 'docs', `burst-${index}`), {
          concurrency: 'unbounded',
        }),
      );
      const started = yield* Clock.currentTimeMillis;
      const mobile = yield* write(writer, worktrees, 'mobile', 'sync');
      expect(yield* Clock.currentTimeMillis).toBe(started);
      expect(structured(mobile)).toMatchObject({pushState: 'pending', share: 'mobile'});
      yield* until(
        'the mobile push',
        Effect.map(stateOf(writer, String(structured(mobile).operationId)), state => state === 'pushed'),
      );
      expect(git.pushes(worktrees.mobile)).toBe(1);
      yield* Fiber.join(burst);
      expect(git.pushes(worktrees.docs)).toBe(1);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a write to a stuck share fails with share-stuck while another share still writes', () =>
    Effect.gen(function* () {
      const git = makeScriptedShareGit(worktree =>
        EffectString.endsWith('docs')(worktree)
          ? fails(
              'remote: Permission to team/docs.git denied.\nfatal: unable to access: The requested URL returned error: 403',
            )
          : ok,
      );
      const {writer, worktrees} = yield* startWriter(git.runner);
      yield* write(writer, worktrees, 'docs', 'first');
      yield* until(
        'a stuck docs share',
        Effect.map(writer.shareStatuses, statuses => statuses[0]?.state === 'stuck'),
      );
      expect(yield* write(writer, worktrees, 'docs', 'second')).toMatchObject({
        isError: true,
        structuredContent: {failureCode: 'share-stuck', share: 'docs'},
      });
      expect(structured(yield* write(writer, worktrees, 'mobile', 'sync'))).toMatchObject({share: 'mobile'});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('an operator retry keeps rebase-stuck while the rebase still cannot be aborted', () =>
    Effect.gen(function* () {
      let midRebase = false;
      const git = makeScriptedShareGit(
        worktree => (EffectString.endsWith('docs')(worktree) ? fails(' ! [rejected] main -> main (fetch first)') : ok),
        call => {
          if (!EffectString.endsWith('docs')(call.worktree)) return undefined;
          if (call.args[0] === 'rebase')
            return Effect.sync(() => {
              midRebase = true;
              return gitResult('', 1, 'error: could not apply');
            });
          if (midRebase && EffectArray.join(call.args, ' ') === 'rev-parse --abbrev-ref HEAD')
            return Effect.succeed(gitResult('HEAD\n'));
          return undefined;
        },
      );
      const {writer, worktrees} = yield* startWriter(git.runner);
      yield* write(writer, worktrees, 'docs', 'first');
      yield* until(
        'a rebase-stuck docs share',
        Effect.map(writer.shareStatuses, statuses => statuses[0]?.reason === 'rebase-stuck'),
      );
      expect(yield* writer.retryShare('docs')).toMatchObject({reason: 'rebase-stuck', state: 'stuck'});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});

effectIt.layer(TestSystemInfoLayer)('push failure classes', it => {
  it.effect('classifies push output', () =>
    Effect.sync(() => {
      expect(classifyPushFailure('fatal: unable to access: The requested URL returned error: 503')).toBe('transient');
      expect(classifyPushFailure('fatal: unable to access: Could not resolve host: github.com')).toBe('transient');
      expect(classifyPushFailure('fatal: Authentication failed for https://github.com/team/docs.git/')).toBe('auth');
      expect(classifyPushFailure(' ! [rejected]        main -> main (fetch first)')).toBe('rejected');
      expect(classifyPushFailure('remote: Repository not found.')).toBe('permanent');
      expect(classifyPushFailure(' ! [remote rejected] main -> main (protected branch hook declined)')).toBe(
        'permanent',
      );
      expect(classifyPushFailure(' ! [remote rejected] main -> main (cannot lock ref)')).toBe('transient');
      expect(classifyPushFailure('remote: access denied\nfatal: The requested URL returned error: 403')).toBe(
        'permanent',
      );
      expect(classifyPushFailure('remote: access denied\nfatal: The requested URL returned error: 401')).toBe('auth');
      expect(classifyPushFailure('remote: API rate limit exceeded\nfatal: The requested URL returned error: 403')).toBe(
        'transient',
      );
    }),
  );
});

/**
 * The real shared write into the `docs` share with a write token burst and no refill, as the test clock does not
 * move. The worktree is a Git repository; the commit is scripted: `beforeCommit` can fail it, and content that was
 * committed before has nothing to commit.
 */
const startRateLimitedWriter = Effect.fnUntraced(function* (
  durableWriteBurst: number,
  beforeCommit: (relativePath: string) => Effect.Effect<void, unknown> = () => Effect.void,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const {home, worktrees} = yield* makeHome();
  const worktree = worktrees.docs;
  yield* registerShares(home, {docs: worktree});
  const scripted = makeScriptedShareGit(() => never);
  const committed = new Map<string, string>();
  const writer = yield* makeTeamMemoryWriter({
    batchWindowMilliseconds: 0,
    git: {
      ...scripted.runner,
      commit: (directory, relativePath, message) =>
        Effect.gen(function* () {
          const content = yield* fs.readFileString(path.join(directory, relativePath));
          if (committed.get(relativePath) === content) return ['git commit: nothing to commit'];
          yield* beforeCommit(relativePath);
          committed.set(relativePath, content);
          return yield* scripted.runner.commit(directory, relativePath, message);
        }),
    },
    indexUpdate: () => Effect.succeed({state: 'current' as const}),
    metrics: makeTeamMemoryMetrics(),
    runtime: runtimeFor(home),
    shares: [{id: 'docs', worktree}],
    writeRate: {durableWriteBurst, durableWritesPerMinute: 60},
  });
  const remember = (topic: string, bodyText: string, expectedContentHash?: string) =>
    writer.writeDurable('docs', expectedContentHash, mode =>
      writeCursorCloudSharedMemory(
        runtimeFor(home),
        {root: rootOf('docs'), team: 'docs'},
        {
          bodyText,
          deferRecallIndexRefresh: true,
          expectedContentHash,
          metadata: {
            kind: 'durable',
            project: 'demo',
            schemaVersion: MEMORY_SCHEMA_VERSION,
            sourceAgentClient: 'test',
            status: 'active',
            timestamp: '2026-12-01T00:00:00.000Z',
            topic,
          },
        },
        mode,
      ),
    );
  return {remember, scripted, writer};
});

const RATE_LIMITED = {
  isError: true,
  structuredContent: {failureCode: 'busy', retryAfterMs: 1000, retrySafe: true, share: 'docs', state: 'failed'},
};

describe('durable write rate limit', () => {
  effectIt.effect('an identical retry and a memory-conflict take no token, also while the bucket is empty', () =>
    Effect.gen(function* () {
      const {remember, scripted} = yield* startRateLimitedWriter(2);
      const first = yield* remember('cache', 'The cache evicts after ten minutes.');
      expect(first.isError, JSON.stringify(first)).not.toBe(true);
      const unchangedAndConflict = Effect.gen(function* () {
        const retry = yield* remember('cache', 'The cache evicts after ten minutes.');
        expect(retry.isError, JSON.stringify(retry)).not.toBe(true);
        expect(structured(retry).operationId).toBe(structured(first).operationId);
        expect(
          yield* remember('cache', 'The cache evicts after one minute.', EffectString.repeat(64)('0')),
        ).toMatchObject({
          isError: true,
          structuredContent: {failureCode: 'memory-conflict'},
        });
      });
      yield* unchangedAndConflict;
      // The second token is still there, and it is the last one.
      expect((yield* remember('second', 'A second note.')).isError).not.toBe(true);
      expect(yield* remember('third', 'A third note.')).toMatchObject(RATE_LIMITED);
      yield* unchangedAndConflict;
      expect(scripted.commits).toHaveLength(2);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a write that fails before its commit returns its token; a committed one keeps it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const {remember, writer} = yield* startRateLimitedWriter(1, relativePath =>
        EffectString.endsWith('/failed.md')(relativePath)
          ? Effect.fail('commit-failed')
          : EffectString.endsWith('/defect.md')(relativePath)
            ? Effect.die(new Error('commit defect'))
            : Effect.void,
      );
      expect(yield* remember('failed', 'A note whose commit fails.')).toMatchObject({
        isError: true,
        structuredContent: {failureCode: 'write-rejected'},
      });
      expect(Exit.isFailure(yield* Effect.exit(remember('defect', 'A note whose commit has a defect.')))).toBe(true);
      // Both gave the only token back. This write commits and then fails its journal record, so it keeps the token.
      yield* fs.remove(writer.journal.file, {force: true});
      yield* fs.makeDirectory(writer.journal.file);
      expect(yield* remember('committed', 'A note whose journal record fails.')).toMatchObject({
        structuredContent: {failureCode: 'journal-unavailable'},
      });
      expect(yield* remember('next', 'The next note.')).toMatchObject(RATE_LIMITED);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});

describe('personal write rights', () => {
  const config = {
    limits: DEFAULT_TEAM_MEMORY_LIMITS,
    shares: EffectArray.map(SHARES, id => ({id, remoteWrites: true})),
  };
  const person = (shares: TeamMemoryPerson['shares'], handoffs: TeamMemoryPerson['handoffs'] = 'none') => ({
    identity: teamMemoryPersonIdentity(
      config,
      {'x-forwarded-user-agent': 'cursor/1.0'},
      {handoffs, label: 'alice', shares},
    ),
    transport: 'http' as const,
  });
  const durable = (extra: Readonly<Record<string, unknown>> = {}) => ({
    kind: 'durable',
    project: 'demo',
    share: 'docs',
    text: 'The cache evicts after ten minutes.',
    topic: 'cache',
    ...extra,
  });
  const handoff = (extra: Readonly<Record<string, unknown>> = {}) => ({
    kind: 'handoff',
    project: 'demo',
    text: 'task: cache\nnext_step: measure it',
    topic: 'cache-work',
    ...extra,
  });

  const startToolsWith = Effect.fnUntraced(function* (beforeWrite: () => Effect.Effect<void> = () => Effect.void) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const git = makeScriptedShareGit(() => ok);
    const {home, writer, worktrees} = yield* startWriter(git.runner);
    yield* registerShares(home, worktrees);
    const registry = new EffectMcpServerRegistry();
    registerTeamMemoryTools(registry, runtimeFor(home), {
      label: 'Team memory',
      resolve: identity => Effect.succeed(teamMemoryScope(config, USER, identity)),
      // `beforeWrite` runs after the tool read the replaced memory and before it takes the share lock.
      writer: {
        ...writer,
        writeDurable: <R>(
          share: string,
          expectedContentHash: string | undefined,
          run: (mode: SharedMemoryServerMode) => Effect.Effect<CallToolResult, never, R>,
          replacedUri?: string,
        ) => Effect.andThen(beforeWrite(), writer.writeDurable(share, expectedContentHash, run, replacedUri)),
      },
    });
    /** Every file of the data home with its content: the worktrees, the store and the journal. */
    const files = Effect.gen(function* () {
      const content: Record<string, string> = {};
      for (const entry of yield* fs.readDirectory(home, {recursive: true})) {
        const file = path.join(home, entry);
        if ((yield* fs.stat(file)).type === 'File') content[entry] = yield* fs.readFileString(file);
      }
      return {commits: git.commits.length, content, sequence: writer.journal.lastSequence()};
    });
    const remember = (args: Record<string, unknown>, context: ReturnType<typeof person>) =>
      registry.invokeTool('remember_context', args, context);
    return {files, home, remember, worktrees};
  });
  const startTools = startToolsWith();

  effectIt.effect('a person writes with the right for the share or the handoffs, and the memory has the label', () =>
    Effect.gen(function* () {
      const {files, remember} = yield* startTools;
      const alice = person({docs: 'write'}, 'write');
      const stored = yield* remember(durable({sourceAgentClient: 'person:mallory'}), alice);
      expect(structured(stored)).toMatchObject({share: 'docs'});
      expect(structured(yield* remember(handoff(), alice)).operationId).toBeDefined();
      const {commits, content} = yield* files;
      expect(commits).toBe(1);
      const memories = EffectArray.filter(EffectRecord.values(content), EffectString.startsWith('MEMORY'));
      expect(memories.length).toBeGreaterThanOrEqual(2);
      for (const memory of memories)
        expect(memory).toMatch(/^source_agent_client: person:alice;unverified:cursor\/1\.0$/mu);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a write without the right fails and changes no file, commit, journal or store entry', () =>
    Effect.gen(function* () {
      const {files, remember} = yield* startTools;
      const author = person({docs: 'write', mobile: 'write'}, 'write');
      const written = structured(yield* remember(durable(), author));
      const saved = structured(yield* remember(handoff(), author));
      const before = yield* files;
      const refusals = [
        ['read', durable(), person({docs: 'read'}), 'token-read-only'],
        ['propose', durable(), person({docs: 'propose'}), 'token-read-only'],
        ['no share', durable(), person({}, 'write'), 'token-read-only'],
        ['write elsewhere', durable(), person({docs: 'read', mobile: 'write'}), 'token-read-only'],
        ['propose here', durable(), person({docs: 'propose', mobile: 'write'}), 'token-read-only'],
        [
          'by address',
          durable({replaceUri: written.memoryUri, share: ''}),
          person({docs: 'read', mobile: 'write'}),
          'token-read-only',
        ],
        [
          'replace',
          durable({replaceUri: written.memoryUri, share: ''}),
          person({mobile: 'write'}),
          'share-not-allowed',
        ],
        [
          'by address without a writable share',
          durable({replaceUri: written.memoryUri, share: ''}),
          person({docs: 'read'}),
          'token-read-only',
        ],
        ['handoff without a right', handoff(), person({docs: 'write'}), 'token-read-only'],
        ['handoff read', handoff(), person({docs: 'write'}, 'read'), 'token-read-only'],
        [
          'handoff archive',
          handoff({replaceUri: saved.memoryUri, status: 'archived'}),
          person({docs: 'write'}, 'read'),
          'token-read-only',
        ],
      ] as const;
      for (const [name, args, context, failureCode] of refusals) {
        const refused = yield* remember(args, context);
        expect(refused.isError, name).toBe(true);
        expect(structured(refused), name).toMatchObject({failureCode});
        if (args.kind === 'durable' && failureCode === 'token-read-only' && name !== 'no share')
          expect(JSON.stringify(refused.content), name).toContain('no right to write to share docs');
        expect(yield* files, name).toEqual(before);
      }
      // An address in a hidden share gets the answer of an unknown share.
      const hidden = yield* remember(durable({replaceUri: written.memoryUri, share: ''}), person({mobile: 'read'}));
      expect(structured(hidden)).toEqual({failureCode: 'token-read-only', retrySafe: false});
      expect(JSON.stringify(hidden)).not.toContain('docs');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a new project without share offers only the shares where the person can write', () =>
    Effect.gen(function* () {
      const {remember} = yield* startTools;
      const refused = yield* remember(
        durable({project: 'new-app', share: ''}),
        person({docs: 'read', mobile: 'write'}),
      );
      expect(structured(refused)).toMatchObject({
        allowedShares: [{share: 'mobile'}],
        failureCode: 'share-required',
      });
      expect(JSON.stringify(refused)).not.toContain('docs');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a replacement keeps the header fields of the version that it replaces under the share lock', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      let change: Effect.Effect<void> = Effect.void;
      const {home, remember, worktrees} = yield* startToolsWith(() => change);
      const alice = person({docs: 'write'});
      const file = ['durable', 'projects', 'demo'];
      type Args = {
        readonly hash?: true;
        readonly keywords?: readonly string[];
        readonly clearKeywords?: true;
      };
      // The last value is one keyword that the older and the current version both have.
      const cases: ReadonlyArray<readonly [string, Args, string | undefined, number | undefined, string?]> = [
        ['no keyword arguments', {}, 'current', undefined],
        ['with the content hash', {hash: true}, 'current', undefined],
        ['keywords', {keywords: ['mine']}, 'mine', undefined],
        ['clearKeywords', {clearKeywords: true}, undefined, 1],
        // The keyword rules for new writes reject one letter, and a replacement still keeps it.
        ['stored keyword that the rules reject', {}, 'c', undefined, 'c'],
      ];
      for (const [index, [name, {hash, ...args}, keywords, cleared, shared]] of cases.entries()) {
        const topic = `cache-${index}`;
        const written = structured(yield* remember(durable({topic}), alice));
        const copies = [
          path.join(home, 'data', 'local', 'user', USER, 'memories', 'shared', 'docs', ...file, `${topic}.md`),
          path.join(worktrees.docs, ...file, `${topic}.md`),
        ];
        const original = yield* fs.readFileString(copies[0]);
        const setHeaders = (version: string) =>
          Effect.forEach(
            copies,
            copy =>
              fs.writeFileString(
                copy,
                EffectString.replace(
                  `\ntopic: ${topic}\n`,
                  `\ntopic: ${topic}\nkeywords: ${shared ?? version}\nworkspace_scope: packages/${version}\n`,
                )(original),
              ),
            {discard: true},
          ).pipe(Effect.orDie);
        yield* setHeaders('older');
        change = setHeaders('current');
        const replaced = yield* remember(
          durable({
            ...args,
            ...(hash ? {expectedContentHash: written.contentHash} : {}),
            replaceUri: written.memoryUri,
            share: '',
            text: 'The cache evicts after one hour.',
            topic,
          }),
          alice,
        );
        change = Effect.void;
        expect(replaced.isError, name).not.toBe(true);
        expect(structured(replaced).clearedKeywords, name).toBe(cleared);
        const stored = yield* fs.readFileString(copies[1]);
        expect(stored, name).toContain('one hour');
        expect(
          {
            keywords: /^keywords: (.*)$/mu.exec(stored)?.[1],
            scope: /^workspace_scope: (.*)$/mu.exec(stored)?.[1],
          },
          name,
        ).toEqual({keywords, scope: 'packages/current'});
      }
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a line break at the end of a stored file does not refuse a relation or a replacement', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const {home, remember, worktrees} = yield* startTools;
      const alice = person({docs: 'write'});
      const target = structured(yield* remember(durable({topic: 'target'}), alice)).memoryUri;
      const file = path.join('docs', 'durable', 'projects', 'demo', 'target.md');
      for (const copy of [
        path.join(home, 'data', 'local', 'user', USER, 'memories', 'shared', file),
        path.join(path.dirname(worktrees.docs), file),
      ])
        yield* fs.writeFileString(copy, '\n', {flag: 'a'});
      const relations = [{type: 'depends_on', uri: target}];
      const source = yield* remember(durable({relations, topic: 'source'}), alice);
      expect(JSON.stringify(source.content)).toContain('Stored shared memory');
      const replacement = durable({replaceUri: target, share: '', text: 'New text.', topic: 'target'});
      expect(JSON.stringify((yield* remember(replacement, alice)).content)).toContain('Updated shared memory');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a share that a person cannot read has the answer of an unknown share', () =>
    Effect.gen(function* () {
      const {remember} = yield* startTools;
      const alice = person({docs: 'write'});
      // The project exists only in the hidden share, so for this person it is a new project.
      yield* remember(durable({project: 'payments', share: 'mobile'}), person({mobile: 'write'}));
      const byProject = yield* remember(durable({project: 'payments', share: ''}), alice);
      expect(structured(byProject).failureCode).toBe('share-required');
      expect(JSON.stringify(byProject)).not.toContain('mobile');
      const named = (share: string) =>
        Effect.map(remember(durable({share}), alice), result =>
          EffectString.replaceAll(share, '<share>')(JSON.stringify([result.content, result.structuredContent])),
        );
      expect(yield* named('mobile')).toBe(yield* named('unknown'));
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});

describe('push retry by class', () => {
  const statusTool = (writer: Effect.Success<ReturnType<typeof makeTeamMemoryWriter>>, home: string) => {
    const registry = new EffectMcpServerRegistry();
    registerMemoryWriteStatusTool(registry, runtimeFor(home), writer);
    return (operationId: string) =>
      Effect.map(
        registry.invokeTool(
          'memory_write_status',
          {operationId},
          gatewayRequestContext({limits: DEFAULT_TEAM_MEMORY_LIMITS, shares: [{id: 'docs'}, {id: 'mobile'}]}),
        ),
        result => structured(result).state,
      );
  };

  effectIt.effect('a transient outage backs off from 2 seconds; the write is pending, then pushed', () =>
    Effect.gen(function* () {
      const attempts: number[] = [];
      const git = makeScriptedShareGit((_worktree, attempt) =>
        Effect.gen(function* () {
          attempts.push(yield* Clock.currentTimeMillis);
          return attempt <= 3
            ? gitResult('', 1, 'fatal: unable to access: The requested URL returned error: 503')
            : gitResult();
        }),
      );
      const backoffs = yield* makeBackoffs;
      const {writer, worktrees, home, metrics} = yield* startWriter(git.runner, undefined, backoffs.sleep);
      const status = statusTool(writer, home);
      const receipt = yield* write(writer, worktrees, 'docs', 'cache');
      const operationId = String(structured(receipt).operationId);
      const first = yield* backoffs.next;
      expect(attempts).toHaveLength(1);
      expect(first.milliseconds).toBe(2000);
      expect(yield* status(operationId)).toBe('pending');
      expect((yield* writer.shareStatuses)[0]).toMatchObject({retryAt: 2000, share: 'docs', state: 'degraded'});
      expect(structured(yield* write(writer, worktrees, 'docs', 'during-outage'))).toMatchObject({
        shareHealth: 'degraded',
      });
      yield* backoffs.end(first);
      const second = yield* backoffs.next;
      expect(attempts).toHaveLength(2);
      expect(second.milliseconds).toBe(4000);
      yield* backoffs.end(second);
      const third = yield* backoffs.next;
      expect(attempts).toHaveLength(3);
      expect(yield* status(operationId)).toBe('pending');
      yield* backoffs.end(third);
      // The backlog empties a moment after the writes are marked pushed.
      yield* until(
        'the empty backlog after recovery',
        Effect.map(writer.shareStatuses, statuses => statuses[0]?.unpushedCommits === 0),
      );
      expect(yield* status(operationId)).toBe('pushed');
      expect(attempts).toEqual([0, 2000, 6000, 14_000]);
      expect((yield* writer.shareStatuses)[0]).toMatchObject({share: 'docs', state: 'healthy', unpushedCommits: 0});
      const scraped = yield* metrics.scrape({recallQueued: 0, recallRunning: 0, sessions: 0});
      expect(scraped).toContain('threadnote_share_push_total{push_result="transient",share="docs"} 3');
    }).pipe(provideTestLayer(Layer.merge(ApplicationLayer, TestSystemInfoLayer))),
  );

  effectIt.effect('a 401 retries once at once; a second 401 counts a token failure and backs off', () =>
    Effect.gen(function* () {
      const answers = ['401', 'ok', '401', '401', 'ok'];
      const git = makeScriptedShareGit((_worktree, attempt) =>
        answers[attempt - 1] === '401'
          ? fails('fatal: Authentication failed for https://github.com/team/docs.git/')
          : ok,
      );
      const backoffs = yield* makeBackoffs;
      const {writer, worktrees, metrics} = yield* startWriter(git.runner, undefined, backoffs.sleep);
      const first = yield* write(writer, worktrees, 'docs', 'first');
      yield* until(
        'the first write in Git',
        Effect.map(stateOf(writer, String(structured(first).operationId)), state => state === 'pushed'),
      );
      expect(git.pushes()).toBe(2);
      yield* write(writer, worktrees, 'docs', 'second');
      const backoff = yield* backoffs.next;
      expect(git.pushes()).toBe(4);
      expect(backoff.milliseconds).toBe(2000);
      yield* backoffs.end(backoff);
      yield* until(
        'the push after the backoff',
        Effect.sync(() => git.pushes() === 5),
      );
      const scraped = yield* metrics.scrape({recallQueued: 0, recallRunning: 0, sessions: 0});
      expect(scraped).toContain('threadnote_share_push_token_failures_total{share="docs"} 1');
    }).pipe(provideTestLayer(Layer.merge(ApplicationLayer, TestSystemInfoLayer))),
  );

  effectIt.effect('a non-fast-forward push fetches, rebases and pushes again', () =>
    Effect.gen(function* () {
      const released = yield* Deferred.make<void>();
      const git = makeScriptedShareGit((_worktree, attempt) =>
        attempt === 1
          ? fails(' ! [rejected]        main -> main (fetch first)\nerror: failed to push some refs')
          : Effect.andThen(Deferred.await(released), ok),
      );
      // The status at the moment the good push is counted: the write is `pushed` by then (issue #1472).
      const observed: Array<{readonly lastPushResult: unknown; readonly state: unknown}> = [];
      let observe: Effect.Effect<void> = Effect.void;
      const base = makeTeamMemoryMetrics();
      const metrics: TeamMemoryMetrics = {
        ...base,
        sharePush: (share, result) =>
          Effect.andThen(result === 'ok' ? observe : Effect.void, base.sharePush(share, result)),
      };
      const {writer, worktrees} = yield* startWriter(git.runner, metrics);
      const receipt = yield* write(writer, worktrees, 'docs', 'cache');
      observe = Effect.gen(function* () {
        const state = yield* stateOf(writer, String(structured(receipt).operationId)).pipe(Effect.orDie);
        const lastPushResult = (yield* writer.shareStatuses)[0]?.lastPushResult;
        observed.push({lastPushResult, state});
      });
      yield* Deferred.succeed(released, undefined);
      // The push is counted after the write is marked pushed, so the state alone can come before the observation.
      yield* until(
        'the push after the rebase',
        Effect.sync(() => observed.length > 0),
      );
      const commands = EffectArray.map(git.calls, call => call.args[0]);
      expect(EffectArray.filter(commands, command => command !== 'rev-parse')).toEqual([
        'rev-list',
        'status',
        'rev-list',
        'status',
        'push',
        'fetch',
        'rebase',
        'rev-list',
        'push',
      ]);
      expect(observed).toEqual([{lastPushResult: 'ok', state: 'pushed'}]);
      expect((yield* writer.shareStatuses)[0]).toMatchObject({lastPushResult: 'ok', state: 'healthy'});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a rebase that drops every local commit clears the push failure from the share status', () =>
    Effect.gen(function* () {
      // The remote already has the content: after the rebase, no local commit remains, so no push follows.
      let rebased = false;
      const git = makeScriptedShareGit(
        () => fails(' ! [rejected]        main -> main (fetch first)'),
        call => {
          if (call.args[0] === 'rebase') rebased = true;
          return rebased && call.args[0] === 'rev-list' ? Effect.succeed(gitResult('0\n')) : undefined;
        },
      );
      const {writer, worktrees} = yield* startWriter(git.runner);
      const receipt = yield* write(writer, worktrees, 'docs', 'cache');
      yield* until(
        'the write after the rebase',
        Effect.map(stateOf(writer, String(structured(receipt).operationId)), state => state === 'pushed'),
      );
      expect(git.pushes()).toBe(1);
      const status = (yield* writer.shareStatuses)[0];
      expect(status).toMatchObject({lastPushCleared: 'backlog-empty', state: 'healthy', unpushedCommits: 0});
      expect(status?.lastPushResult).toBeUndefined();
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('Git output that does not parse never pushes an empty source and never marks a write pushed', () =>
    Effect.gen(function* () {
      const broken = {head: true, count: false};
      const git = makeScriptedShareGit(
        (_worktree, attempt) => (attempt === 1 ? fails(' ! [rejected]        main -> main (fetch first)') : ok),
        call => {
          if (broken.head && EffectArray.join(call.args, ' ') === 'rev-parse HEAD') return ok;
          if (broken.count && call.args[0] === 'rev-list') return fails('fatal: bad revision');
          return undefined;
        },
      );
      const backoffs = yield* makeBackoffs;
      const {writer, worktrees} = yield* startWriter(git.runner, undefined, backoffs.sleep);
      const operationId = String(structured(yield* write(writer, worktrees, 'docs', 'cache')).operationId);
      // An empty HEAD is never pushed: the refspec would delete the remote branch.
      const first = yield* backoffs.next;
      expect(git.pushes()).toBe(0);
      expect(yield* stateOf(writer, operationId)).toBe('pending');
      broken.head = false;
      broken.count = true;
      // The rebase cannot count the backlog: it stays whole, and nothing is marked pushed.
      yield* backoffs.end(first);
      const second = yield* backoffs.next;
      expect(git.pushes()).toBe(1);
      expect((yield* writer.shareStatuses)[0]).toMatchObject({unpushedCommits: 1});
      expect(yield* stateOf(writer, operationId)).toBe('pending');
      broken.count = false;
      yield* backoffs.end(second);
      yield* until(
        'the push after the backoff',
        Effect.map(stateOf(writer, operationId), state => state === 'pushed'),
      );
      for (const call of git.calls)
        if (call.args[0] === 'push') expect(call.args[2]).toMatch(/^[0-9a-f]{40}:refs\/heads\/main$/u);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a permanent error makes the share stuck at once and stops retries', () =>
    Effect.gen(function* () {
      const git = makeScriptedShareGit(() => fails('remote: Repository not found.'));
      const {writer, worktrees} = yield* startWriter(git.runner);
      const receipt = yield* write(writer, worktrees, 'docs', 'cache');
      yield* until(
        'a stuck docs share',
        Effect.map(writer.shareStatuses, statuses => statuses[0]?.state === 'stuck'),
      );
      expect((yield* writer.shareStatuses)[0]).toMatchObject({
        lastPushResult: 'permanent',
        reason: 'permanent-error',
        state: 'stuck',
      });
      yield* TestClock.adjust(60 * 60 * 1000);
      expect((yield* writer.shareStatuses)[0]?.retryAt).toBeUndefined();
      expect(git.pushes()).toBe(1);
      expect(yield* writer.writeStatus(String(structured(receipt).operationId))).toMatchObject({
        structuredContent: {state: 'stuck'},
      });
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a fetch that waits on the network does not block writes to its share', () =>
    Effect.gen(function* () {
      const network = yield* Deferred.make<void>();
      const git = makeScriptedShareGit(
        (_worktree, attempt) => (attempt === 1 ? fails(' ! [rejected]        main -> main (fetch first)') : ok),
        call => (call.args[0] === 'fetch' ? Effect.as(Deferred.await(network), gitResult()) : undefined),
      );
      const {writer, worktrees} = yield* startWriter(git.runner);
      yield* write(writer, worktrees, 'docs', 'first');
      yield* until(
        'the fetch',
        Effect.sync(() => EffectArray.some(git.calls, call => call.args[0] === 'fetch')),
      );
      const second = yield* write(writer, worktrees, 'docs', 'second');
      expect(structured(second)).toMatchObject({pushState: 'pending', share: 'docs'});
      yield* Deferred.succeed(network, undefined);
      yield* until(
        'the second write in Git',
        Effect.map(stateOf(writer, String(structured(second).operationId)), state => state === 'pushed'),
      );
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a commit whose journal append fails still pushes, counts in health, and says it is committed', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const network = yield* Deferred.make<void>();
      const git = makeScriptedShareGit(() => Effect.as(Deferred.await(network), gitResult()));
      const {writer, worktrees} = yield* startWriter(git.runner);
      // A directory in place of the journal file makes every append fail.
      yield* fs.remove(writer.journal.file, {force: true});
      yield* fs.makeDirectory(writer.journal.file);
      const result = yield* write(writer, worktrees, 'docs', 'cache');
      expect(result).toMatchObject({isError: true, structuredContent: {failureCode: 'journal-unavailable'}});
      expect(JSON.stringify(result.content)).toContain('committed');
      expect((yield* writer.shareStatuses)[0]).toMatchObject({
        oldestUnpushedAgeSeconds: 0,
        share: 'docs',
        unpushedCommits: 1,
      });
      yield* Deferred.succeed(network, undefined);
      yield* until(
        'the push of the unjournaled commit',
        Effect.map(writer.shareStatuses, statuses => statuses[0]?.unpushedCommits === 0),
      );
      expect(git.pushes(worktrees.docs)).toBe(1);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a refresh fetch waits for a push in flight of the same share, and writes do not', () =>
    Effect.gen(function* () {
      const network = yield* Deferred.make<void>();
      const git = makeScriptedShareGit(() => Effect.as(Deferred.await(network), gitResult()));
      const {writer, worktrees} = yield* startWriter(git.runner);
      const fetches = () =>
        EffectArray.filter(git.calls, call => call.args[0] === 'fetch' && call.worktree === worktrees.docs).length;
      yield* write(writer, worktrees, 'docs', 'cache');
      yield* until(
        'the push in flight',
        Effect.sync(() => git.pushes(worktrees.docs) === 1),
      );
      expect(yield* writer.requestRefresh('docs')).toBe(true);
      yield* TestClock.adjust(Duration.millis(DEFAULT_REFRESH_DEBOUNCE_MILLISECONDS));
      for (let attempt = 0; attempt < 20; attempt += 1) yield* TestClock.withLive(Effect.sleep('2 millis'));
      // Both update the remote-tracking ref, so the fetch waits; a write takes only the share lock and goes on.
      expect(fetches()).toBe(0);
      expect(structured(yield* write(writer, worktrees, 'docs', 'runbook')).persistence).toBe('shared-git-committed');
      yield* Deferred.succeed(network, undefined);
      yield* until(
        'the refresh fetch',
        Effect.sync(() => fetches() >= 1),
      );
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('the journal keeps only the latest record of a URI once its writes are pushed', () =>
    Effect.gen(function* () {
      const git = makeScriptedShareGit(() => ok);
      const {home, writer, worktrees} = yield* startWriter(git.runner);
      for (let index = 0; index < 5; index += 1) yield* write(writer, worktrees, 'docs', 'cache');
      yield* until(
        'the last write in Git',
        Effect.map(stateOf(writer, writer.journal.operationId(5)), state => state === 'pushed'),
      );
      expect(writer.journal.retainedRecords()).toBe(1);
      expect(writer.journal.unpushedWrites('docs')).toEqual([]);
      expect(yield* stateOf(writer, writer.journal.operationId(1))).toBe('settled');
      expect(yield* stateOf(writer, writer.journal.operationId(6))).toBeUndefined();
      const reloaded = yield* makeTeamMemoryWriteJournal(home);
      expect(reloaded.retainedRecords()).toBe(1);
      expect(reloaded.lastSequence()).toBe(5);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a sequence counts as journaled only after its append finished', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const {home} = yield* makeHome();
      const syncing = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      // The journal exists already, so the gate holds only the append below.
      yield* makeTeamMemoryWriteJournal(home);
      const slowDisk = yield* makeTeamMemoryWriteJournal(home).pipe(
        Effect.provideService(FileSystem.FileSystem, {
          ...fs,
          open: (file, options) =>
            Effect.map(fs.open(file, options), handle =>
              options?.flag === 'a'
                ? new Proxy(handle, {
                    get: (target, key) =>
                      key === 'sync'
                        ? Deferred.succeed(syncing, undefined).pipe(
                            Effect.andThen(Deferred.await(release)),
                            Effect.andThen(target.sync),
                          )
                        : Reflect.get(target, key, target),
                  })
                : handle,
            ),
        }),
      );
      const uri = `${rootOf('docs')}/durable/projects/demo/cache.md`;
      const append = yield* Effect.forkChild(
        slowDisk.appendMany([
          {committed: false, kind: 'remote', path: 'durable/projects/demo/cache.md', share: 'docs', uri},
        ]),
      );
      yield* Deferred.await(syncing);
      expect(slowDisk.lastSequence()).toBe(0);
      expect(slowDisk.operation(1)).toBeUndefined();
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(append);
      expect(slowDisk.lastSequence()).toBe(1);
      expect(slowDisk.lastWriteForUri(uri)).toMatchObject({kind: 'remote', sequence: 1});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a backlog that Git cannot list never marks journaled writes pushed', () =>
    Effect.gen(function* () {
      const {home, worktrees} = yield* makeHome();
      const before = yield* makeTeamMemoryWriteJournal(home);
      for (const share of SHARES)
        yield* before.append({
          committed: true,
          digest: 'digest',
          kind: 'durable',
          path: 'durable/projects/demo/cache.md',
          share,
          uri: `${rootOf(share)}/durable/projects/demo/cache.md`,
        });
      // docs: the remote branch is missing, so the local commits that no remote ref reaches are unpushed. mobile:
      // the ref exists, but the backlog query prints no count, so one push of HEAD must settle it.
      const git = makeScriptedShareGit(
        () => never,
        call => {
          if (call.args[0] === 'rev-parse' && call.args[1] === '--verify')
            return EffectString.endsWith('docs')(call.worktree) ? fails('') : undefined;
          if (call.args[0] !== 'rev-list') return undefined;
          if (EffectArray.contains(call.args, '--remotes')) return Effect.succeed(gitResult('2\n'));
          if (EffectString.endsWith('docs')(call.worktree)) return fails('fatal: bad revision');
          return Effect.succeed(gitResult(''));
        },
      );
      const writer = yield* makeTeamMemoryWriter({
        batchWindowMilliseconds: 0,
        git: git.runner,
        metrics: makeTeamMemoryMetrics(),
        runtime: runtimeFor(home),
        shares: EffectArray.map(SHARES, id => ({id, worktree: worktrees[id]})),
      });
      expect(EffectArray.map(yield* writer.shareStatuses, status => status.unpushedCommits)).toEqual([2, 1]);
      expect(yield* stateOf(writer, writer.journal.operationId(1))).toBe('pending');
      expect(yield* stateOf(writer, writer.journal.operationId(2))).toBe('pending');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'a volume recovery restore makes the store sync marker durable before its commit, so the next start makes the store follow after a stop',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const store = yield* ResourceStore;
        const {home, worktrees} = yield* makeHome();
        const relativePath = 'durable/projects/demo/restored.md';
        const content = 'MEMORY\ntopic: restored\n';
        const uri = `${rootOf('docs')}/${relativePath}`;
        const location = {account: 'local', home, user: USER};
        const marker = path.join(home, ...TEAM_MEMORY_STORE_SYNC_PATH, 'docs.json');
        // After the commit, the process stops before the store follows: Git can no longer read HEAD.
        const state = {committed: false, stopped: false};
        const scripted = makeScriptedShareGit(
          () => ok,
          call => {
            const [command] = call.args;
            if (command === 'show')
              return Effect.succeed(
                state.committed
                  ? gitResult(content)
                  : gitResult('', 128, `fatal: path '${relativePath}' does not exist in 'HEAD'\n`),
              );
            if (command === 'diff' && call.args.includes('--name-only'))
              return Effect.succeed(gitResult(state.committed ? `${relativePath}\0` : ''));
            if (command === 'rev-parse' && call.args[1] === 'HEAD' && state.stopped)
              return fails('fatal: the process stopped');
            return undefined;
          },
        );
        const markerAtCommit: boolean[] = [];
        const git: ShareGitRunner = {
          ...scripted.runner,
          commit: (worktree, file, message) =>
            Effect.gen(function* () {
              markerAtCommit.push(yield* Effect.orDie(fs.exists(marker)));
              const output = yield* scripted.runner.commit(worktree, file, message);
              state.committed = true;
              state.stopped = true;
              return output;
            }),
        };
        const makeWriter = makeTeamMemoryWriter({
          batchWindowMilliseconds: 0,
          git,
          metrics: makeTeamMemoryMetrics(),
          runtime: runtimeFor(home),
          shares: [{id: 'docs', worktree: worktrees.docs}],
        });
        yield* Effect.scoped(
          Effect.gen(function* () {
            const writer = yield* makeWriter;
            expect(yield* writer.restoreDurable('docs', relativePath, [content])).toBe('committed');
          }),
        );
        expect(markerAtCommit).toEqual([true]);
        expect(yield* fs.exists(marker)).toBe(true);
        expect(yield* Effect.exit(store.read(location, uri))).toMatchObject({_tag: 'Failure'});

        // The next start completes the marker before the share accepts writes: the store follows the restored commit.
        state.stopped = false;
        const restart = scripted.calls.length;
        yield* makeWriter;
        expect(
          EffectArray.some(
            scripted.calls.slice(restart),
            call =>
              call.args[0] === 'diff' &&
              call.args.includes(scriptedSha(0)) &&
              call.args.includes(scriptedSha(1)) &&
              call.args.includes('durable/projects'),
          ),
        ).toBe(true);
      }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
