import {it as effectIt} from '@effect/vitest';
import {Database} from 'bun:sqlite';
import {
  Array as EffectArray,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Option,
  Order,
  Predicate,
  Schema,
  String as EffectString,
} from 'effect';
import {TestClock} from 'effect/testing';
import {loadRecallIndexData, recallIndexDatabaseFilename} from '@threadnote/recall/index';
import {stepRecallVectorPreparation} from '@threadnote/recall/background/vector-step';
import {vectorIndexDatabaseFilename} from '@threadnote/recall/vector-index';
import {BUILTIN_MODEL_MANIFESTS} from '@threadnote/inference/models/builtin';
import {LocalModelCatalog} from '@threadnote/inference/models/catalog';
import {selectLocalModel} from '@threadnote/inference/models/selection';
import {LocalModelStore} from '@threadnote/inference/models/store';
import {LocalModelRuntime} from '@threadnote/inference/engine/local-model-runtime';
import {ResourceStore} from '@threadnote/store/resource-store';
import {CommandOutputLimitExceeded} from '@threadnote/platform/command';
import {sharePurgedVersion, sharePurgePathHash} from '@threadnote/threadnote/share/purge_tombstone';
import {compactTeamMemoryIndexes} from '@threadnote/threadnote/team_memory_server/index_compaction';
import {
  ignoreShareAttributes,
  makeDefaultShareGitRunner,
  parseGitSha,
  readGitBlobs,
} from '@threadnote/threadnote/team_memory_server/lane';
import {makeLane} from '@threadnote/threadnote/team_memory_server/reconcile';
import {describe, expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {CHANGE_FEED_PREFIX} from '@threadnote/threadnote/team_memory_server/change_feed';
import type {TeamMemoryObjectStore} from '@threadnote/threadnote/team_memory_server/object_store';
import {makeTeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {PURGE_PREFIX} from '@threadnote/threadnote/team_memory_server/purge';
import {classifyPurgePush, filterFastExport, makePurgeGit} from '@threadnote/threadnote/team_memory_server/purge_git';
import {makeTeamMemoryPurgeRegistry} from '@threadnote/threadnote/team_memory_server/purge_registry';
import {startTeamMemoryWriterRole} from '@threadnote/threadnote/team_memory_server/recovery';
import {TeamMemoryPurgeRecordSchema} from '@threadnote/threadnote/team_memory_server/write_journal';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {gitIn, gitResult} from '../helpers/team-memory-server.js';
import {eventually, noAnswer, remoteHas, ROOT, SHARE, USER} from '../helpers/team-memory-writer.js';
import {
  file,
  finished,
  gitLeaks,
  laptopClone,
  laptopNote,
  laptopWrites,
  LEAKED,
  LEAKED_URI,
  leaksIn,
  prepareVectors,
  purge,
  REASON,
  SECRET,
  settled,
  setup,
  TUNING,
  writeLeakedNote,
  type Writer,
} from '../helpers/team-memory-purge.js';

const decodeRecord = Schema.decodeUnknownSync(Schema.fromJsonString(TeamMemoryPurgeRecordSchema));

const isForced = (args: readonly string[]) => EffectArray.some(args, EffectString.startsWith('--force'));

/** An object store whose calls a test can watch, fail or hold. */
const makeFaultStore = (base: TeamMemoryObjectStore) => {
  const faults: {
    put: ((key: string, body: Uint8Array) => Effect.Effect<void, unknown>) | undefined;
    remove: ((key: string) => Effect.Effect<void, unknown>) | undefined;
  } = {put: undefined, remove: undefined};
  const store: TeamMemoryObjectStore = {
    ...base,
    put: (key, body) =>
      Effect.andThen(Effect.orDie(Effect.suspend(() => faults.put?.(key, body) ?? Effect.void)), base.put(key, body)),
    delete: key =>
      Effect.andThen(Effect.orDie(Effect.suspend(() => faults.remove?.(key) ?? Effect.void)), base.delete(key)),
  };
  return {faults, store};
};

describe('team memory purge steps', () => {
  effectIt.live(
    'the intent is in the object store before the first destructive step, and the versions are there before the push',
    () =>
      Effect.gen(function* () {
        const {bucket, git, objectStore, remote, start} = yield* setup();
        const {faults, store} = makeFaultStore(objectStore);
        const writer = yield* start('writer', [], store);
        yield* writeLeakedNote(writer);
        const order: string[] = [];
        const services = yield* Effect.context<Effect.Services<ReturnType<typeof writer.read>>>();
        faults.put = (key, body) =>
          Effect.gen(function* () {
            if (!EffectString.startsWith(PURGE_PREFIX)(key)) return;
            const record = decodeRecord(new TextDecoder().decode(body));
            const served = EffectString.includes('persimmon')(yield* writer.read(LEAKED_URI));
            order.push(`put ${EffectArray.join(record.done, '+')} ${record.entries[0]?.versions.length} ${served}`);
          }).pipe(Effect.provideContext(services));
        git.state.onPush = args =>
          Effect.sync(() => {
            if (isForced(args)) order.push('push');
            return undefined;
          });
        expect(yield* purge(writer)).toMatchObject({state: 'success'});
        // The first record names both versions while the writer still serves the memory.
        expect(order[0]).toBe('put  2 true');
        expect(order[1]).toBe('put drained+deleted 2 false');
        const push = order.indexOf('push');
        expect(push).toBeGreaterThan(1);
        expect(order[push - 1]).toContain('drained+deleted 2');
        expect(order.at(-1)).toContain('drained+deleted+pushed+cleaned+objects');
        expect(yield* leaksIn(`${bucket}/purges`, ['leaked-note', 'zanzibar'])).toEqual([]);
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a purge whose intent cannot be recorded changes nothing',
    () =>
      Effect.gen(function* () {
        const {git, objectStore, start} = yield* setup();
        const {faults, store} = makeFaultStore(objectStore);
        const writer = yield* start('writer', [], store);
        yield* writeLeakedNote(writer);
        faults.put = key =>
          EffectString.startsWith(PURGE_PREFIX)(key) ? Effect.fail('the store is down') : Effect.void;
        const refused = yield* Effect.flip(writer.role.purges.start({reason: REASON, target: LEAKED_URI}));
        expect(refused.code).toBe('store-unavailable');
        expect(yield* writer.read(LEAKED_URI)).toContain('persimmon');
        expect((yield* writer.role.writer.shareStatuses)[0]).toMatchObject({state: 'healthy'});
        expect((yield* writer.role.writer.shareStatuses)[0]).not.toHaveProperty('purge');
        expect(yield* writer.remember('durable', 'next-note', 'A note after the refusal.')).toHaveProperty(
          'operationId',
        );
        expect(EffectArray.some(git.state.pushes, push => EffectString.includes('--force')(push))).toBe(false);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a backlog that does not drain in time fails the purge, changes nothing and clears the state',
    () =>
      Effect.gen(function* () {
        const {git, remote, start} = yield* setup({...TUNING, purgeDrainTimeoutMilliseconds: 500});
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        git.state.blockPush = true;
        yield* writer.remember('durable', 'waiting-note', 'A note that waits for its push.');
        const sequence = writer.role.writer.journal.lastSequence();
        const status = yield* purge(writer);
        expect(status).toMatchObject({state: 'failed', steps: {delete: 'pending', drain: 'pending'}});
        expect(writer.role.writer.journal.lastSequence()).toBe(sequence);
        expect(yield* writer.read(LEAKED_URI)).toContain('persimmon');
        expect((yield* writer.role.writer.shareStatuses)[0]).not.toHaveProperty('purge');
        expect(yield* writer.remember('durable', 'next-note', 'A note after the failure.')).toHaveProperty(
          'operationId',
        );
        git.state.blockPush = false;
        yield* eventually('the backlog in Git', remoteHas(remote, file('next-note')));
        expect(yield* remoteHas(remote, LEAKED)).toBe(true);
        // The same memory can be purged afterwards, and its text was never refused.
        yield* eventually('the share to settle', settled(writer));
        expect(yield* purge(writer)).toMatchObject({state: 'success'});
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a purge that cannot reach the remote shows that it waits, and goes on when the remote is back',
    () =>
      Effect.gen(function* () {
        const {git, remote, start} = yield* setup();
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        let down = true;
        git.state.onPush = args =>
          Effect.sync(() =>
            down && isForced(args) ? gitResult('', 128, `fatal: unable to access ${LEAKED}`) : undefined,
          );
        const {id} = yield* writer.role.purges.start({reason: REASON, target: LEAKED_URI});
        yield* eventually(
          'the purge to wait',
          Effect.sync(() => writer.role.purges.status(id)?.state === 'waiting'),
        );
        expect(writer.role.purges.status(id)).toMatchObject({
          steps: {clean: 'pending', delete: 'done', push: 'pending'},
          lastFailure: 'git-remote-unavailable',
          waitingFor: 'git-remote',
        });
        expect((yield* writer.role.writer.shareStatuses)[0]).toMatchObject({
          purge: {id, lastFailure: 'git-remote-unavailable', state: 'waiting', waitingFor: 'git-remote'},
          state: 'degraded',
        });
        expect(yield* remoteHas(remote, LEAKED)).toBe(true);
        down = false;
        yield* eventually('the purge', finished(writer.role, id));
        expect(writer.role.purges.status(id)).toMatchObject({state: 'success'});
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a volume that is lost before the delete reached the feed does not restore the memory',
    () =>
      Effect.gen(function* () {
        const {bucket, git, objectStore, remote, root, start} = yield* setup();
        const {faults, store} = makeFaultStore(objectStore);
        const id = yield* Effect.scoped(
          Effect.gen(function* () {
            const writer = yield* start('writer', [], store);
            yield* writeLeakedNote(writer);
            // The newest snapshot holds a version that Git lacks, so volume recovery would restore it.
            git.state.blockPush = true;
            yield* writer.remember('durable', 'leaked-note', 'The zanzibar passphrase is lychee.');
            yield* writer.role.snapshots.publish;
            git.state.blockPush = false;
            yield* eventually('the share to settle', settled(writer));
            faults.put = key =>
              EffectString.startsWith(CHANGE_FEED_PREFIX)(key) ? Effect.fail('the store is down') : Effect.void;
            git.state.onPush = args =>
              Effect.succeed(isForced(args) ? gitResult('', 128, 'fatal: no route') : undefined);
            const started = yield* writer.role.purges.start({reason: REASON, target: LEAKED_URI});
            yield* eventually(
              'the purge to wait for the remote',
              Effect.sync(() => writer.role.purges.status(started.id)?.waitingFor === 'git-remote'),
            );
            return started.id;
          }),
        );
        // Before any share is served, the restore file already leaves the memory out.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const home = `${root}/new-volume`;
            yield* startTeamMemoryWriterRole({
              git: git.runner,
              metrics: makeTeamMemoryMetrics(),
              objectStore,
              runtime: {account: 'local', agentContextHome: home, agentId: 'threadnote', user: USER},
            });
            expect(yield* leaksIn(home)).toEqual([]);
          }),
        );
        const second = yield* start('new-volume');
        yield* eventually(
          'the resumed purge to wait for the remote',
          Effect.sync(() => second.role.purges.status(id)?.waitingFor === 'git-remote'),
        );
        expect(yield* second.read(LEAKED_URI)).not.toContain('zanzibar');
        expect(yield* leaksIn(`${root}/new-volume/threadnote`)).toEqual([]);
        git.state.onPush = undefined;
        yield* eventually('the resumed purge', finished(second.role, id));
        expect(second.role.purges.status(id)).toMatchObject({state: 'success'});
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
        expect(yield* leaksIn(bucket)).toEqual([]);
        expect(yield* leaksIn(`${root}/new-volume`)).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  // A stop before the push on a new volume is the case above.
  for (const [seam, volumes] of [
    ['drain', ['writer', 'new-volume']],
    ['delete', ['writer', 'new-volume']],
    ['before-push', ['writer']],
    ['after-push', ['writer', 'new-volume']],
    ['cleanup', ['writer', 'new-volume']],
  ] as const)
    for (const volume of volumes)
      effectIt.live(
        `a writer that stops at the ${seam} step finishes the purge on ${volume === 'writer' ? 'its volume' : 'a new volume'}`,
        () =>
          Effect.gen(function* () {
            const {bucket, git, objectStore, remote, root, start} = yield* setup();
            const {faults, store} = makeFaultStore(objectStore);
            const reached = yield* Deferred.make<void>();
            const stop = Effect.andThen(Deferred.succeed(reached, undefined), Effect.never);
            const id = yield* Effect.scoped(
              Effect.gen(function* () {
                const writer = yield* start('writer', [], store);
                yield* writeLeakedNote(writer);
                if (seam === 'drain') {
                  git.state.blockPush = true;
                  yield* writer.remember('durable', 'waiting-note', 'A note that waits for its push.');
                  yield* eventually(
                    'the feed',
                    Effect.sync(() => writer.role.feed.uploadedThrough() >= writer.role.writer.journal.lastSequence()),
                  );
                }
                faults.put = key =>
                  seam === 'delete' &&
                  EffectString.startsWith(PURGE_PREFIX)(key) &&
                  writer.role.purges.status(EffectString.slice(PURGE_PREFIX.length, -'.json'.length)(key))?.steps
                    .delete === 'done'
                    ? stop
                    : Effect.void;
                faults.remove = () => (seam === 'cleanup' ? stop : Effect.void);
                git.state.onPush = (args, worktree) =>
                  !isForced(args) || (seam !== 'before-push' && seam !== 'after-push')
                    ? noAnswer
                    : seam === 'before-push'
                      ? stop
                      : Effect.andThen(Effect.orDie(git.real.run(worktree, args, undefined)), stop);
                const started = yield* writer.role.purges.start({reason: REASON, target: LEAKED_URI});
                if (seam === 'drain') yield* Effect.sleep(Duration.millis(500));
                else yield* Deferred.await(reached);
                return started.id;
              }),
            );
            git.state.blockPush = false;
            git.state.onPush = undefined;
            const second = yield* start(volume);
            expect(yield* second.read(LEAKED_URI)).not.toContain('persimmon');
            yield* eventually('the resumed purge', finished(second.role, id));
            expect(second.role.purges.status(id)).toMatchObject({share: SHARE, state: 'success'});
            expect(yield* second.read(LEAKED_URI)).not.toContain('persimmon');
            expect(
              yield* second.read(`${EffectString.slice(0, -LEAKED.length)(LEAKED_URI)}${file('after-note')}`),
            ).toContain('after the leak');
            expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
            expect(yield* gitLeaks(second.worktree, 'all')).toEqual([]);
            expect(yield* leaksIn(bucket)).toEqual([]);
            expect(yield* leaksIn(`${root}/${volume}`)).toEqual([]);
            if (seam === 'drain') yield* eventually('the waiting note in Git', remoteHas(remote, file('waiting-note')));
            yield* eventually('the share to be healthy', settled(second));
          }).pipe(provideTestLayer(ApplicationLayer)),
        240_000,
      );
});

describe('a memory that exists again before its purge cleans the indexes', () => {
  effectIt.live(
    'keeps no purged text in an unfinished vector build or an index, and the memory stays served',
    () =>
      Effect.gen(function* () {
        const {start} = yield* setup();
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        const runtime = {account: 'local', agentContextHome: writer.home, agentId: 'threadnote', user: USER};
        yield* loadRecallIndexData(runtime, {includeInactive: true, validateNow: true});
        expect(yield* prepareVectors(runtime)).toBe('embed');
        const vectors = `${writer.home}/indexes/vectors`;
        expect(yield* leaksIn(vectors)).not.toEqual([]);
        // The object store step, which cleans the indexes, waits for the snapshots.
        const id = yield* writer.role.snapshots.exclusive(
          Effect.gen(function* () {
            const started = yield* writer.role.purges.start({reason: REASON, target: LEAKED_URI});
            yield* eventually(
              'the Git step',
              Effect.sync(() => writer.role.purges.status(started.id)?.steps.clean === 'done'),
            );
            yield* eventually(
              'the new memory',
              Effect.map(writer.remember('durable', 'leaked-note', 'A clean wombat.'), result =>
                Predicate.hasProperty(result, 'operationId'),
              ),
            );
            return started.id;
          }),
        );
        yield* eventually('the purge', finished(writer.role, id));
        expect(writer.role.purges.status(id)).toMatchObject({state: 'success'});
        expect(yield* leaksIn(writer.home)).toEqual([]);
        expect(yield* writer.read(LEAKED_URI)).toContain('A clean wombat.');
        expect(yield* writer.recall('wombat')).toContain('leaked-note');
        // The build starts again, from the store.
        expect(yield* prepareVectors(runtime)).toBe('embed');
        expect(yield* leaksIn(vectors, ['wombat'])).not.toEqual([]);
        expect(yield* leaksIn(writer.home)).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );
});

describe('a failure in the drain of a purge', () => {
  const drainCheck = (args: readonly string[]) => args[0] === 'rev-list' && args.includes('--remotes=origin');

  effectIt.live(
    'is tried again, also when the journal write fails',
    () =>
      Effect.gen(function* () {
        const {git, start} = yield* setup();
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        let commands = 0;
        git.state.onRun = args =>
          Effect.sync(() =>
            drainCheck(args) && commands++ === 0 ? gitResult('', 128, 'fatal: no process') : undefined,
          );
        const {journal} = writer.role.writer;
        const {recordPurge} = journal;
        let records = 0;
        Object.assign(journal, {
          recordPurge: (...args: Parameters<typeof recordPurge>) =>
            Effect.suspend(() =>
              args[0].done.includes('drained') && records++ === 0 ? Effect.die('disk-full') : recordPurge(...args),
            ),
        });
        expect(yield* purge(writer)).toMatchObject({state: 'success'});
        expect(commands).toBeGreaterThan(1);
        expect(records).toBeGreaterThan(1);
        yield* eventually('the share to settle', settled(writer));
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'that stays fails the purge with its cause, and the share takes writes again',
    () =>
      Effect.gen(function* () {
        const {git, start} = yield* setup({...TUNING, purgeDrainTimeoutMilliseconds: 1500});
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        let checks = 0;
        git.state.onRun = args =>
          Effect.sync(() => {
            if (!drainCheck(args)) return undefined;
            checks += 1;
            return gitResult('', 128, 'fatal: no process');
          });
        expect(yield* purge(writer)).toMatchObject({lastFailure: 'git-history-unreadable', state: 'failed'});
        // The purge waits before it checks again.
        expect(checks).toBeLessThan(6);
        expect(yield* writer.remember('durable', 'next-note', 'A note after the purge.')).toHaveProperty('operationId');
        expect(yield* writer.read(LEAKED_URI)).toContain('persimmon');
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );
});

describe('a resumed team memory purge', () => {
  /** Starts a purge that cannot push, closes the writer, and returns the purge ID. */
  const stopAtThePush = (
    {git, start}: Pick<Effect.Success<ReturnType<typeof setup>>, 'git' | 'start'>,
    store: TeamMemoryObjectStore,
    before: (writer: Writer) => ReturnType<typeof writeLeakedNote>,
  ) =>
    Effect.scoped(
      Effect.gen(function* () {
        const writer = yield* start('writer', [], store);
        yield* writeLeakedNote(writer);
        yield* before(writer);
        git.state.onPush = args => Effect.succeed(isForced(args) ? gitResult('', 128, 'fatal: no route') : undefined);
        const {id} = yield* writer.role.purges.start({reason: REASON, target: LEAKED_URI});
        yield* eventually(
          'the purge to wait for the remote',
          Effect.sync(() => writer.role.purges.status(id)?.waitingFor === 'git-remote'),
        );
        return id;
      }),
    );

  effectIt.live(
    'that did not push waits while the config names another remote, and ends when the address is correct',
    () =>
      Effect.gen(function* () {
        const context = yield* setup();
        const {git, objectStore, remote, root, start} = context;
        const id = yield* stopAtThePush(context, objectStore, () => Effect.void);
        git.state.onPush = undefined;
        const head = yield* gitIn(remote, 'rev-parse', 'main');
        const second = yield* start('writer', [], objectStore, `${root}/remote/moved.git`);
        yield* eventually(
          'the resumed purge to wait for the share',
          Effect.sync(() => second.role.purges.status(id)?.lastFailure === 'share-remote-changed'),
        );
        const waiting = second.role.purges.status(id);
        expect(waiting).toMatchObject({state: 'waiting', waitingFor: 'share'});
        expect(waiting?.hint).toContain('remote.origin.url');
        expect(waiting?.hint).not.toContain(root);
        expect(yield* gitIn(remote, 'rev-parse', 'main')).toBe(head);
        second.configureRemote(remote);
        yield* eventually('the resumed purge', finished(second.role, id));
        expect(second.role.purges.status(id)).toMatchObject({state: 'success'});
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'that pushed before the stop ends while the config names another remote',
    () =>
      Effect.gen(function* () {
        const {git, objectStore, remote, root, start} = yield* setup();
        const reached = yield* Deferred.make<void>();
        const id = yield* Effect.scoped(
          Effect.gen(function* () {
            const writer = yield* start();
            yield* writeLeakedNote(writer);
            // The remote takes the push, and the writer stops before its record says so.
            git.state.onPush = (args, worktree) =>
              isForced(args)
                ? Effect.orDie(git.real.run(worktree, args, undefined)).pipe(
                    Effect.andThen(Deferred.succeed(reached, undefined)),
                    Effect.andThen(Effect.never),
                  )
                : noAnswer;
            const started = yield* writer.role.purges.start({reason: REASON, target: LEAKED_URI});
            yield* Deferred.await(reached);
            return started.id;
          }),
        );
        git.state.onPush = undefined;
        const second = yield* start('writer', [], objectStore, `${root}/remote/moved.git`);
        yield* eventually('the resumed purge', finished(second.role, id));
        expect(second.role.purges.status(id)).toMatchObject({state: 'success'});
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'does not take the steps of a lost volume for its own after a second start, and loads what a laptop pushed meanwhile',
    () =>
      Effect.gen(function* () {
        const context = yield* setup();
        const {bucket, git, objectStore, remote, root, start} = context;
        const {faults, store} = makeFaultStore(objectStore);
        // The feed of the lost volume stops early, so the sequence of its delete is above the restored feed.
        const id = yield* stopAtThePush(context, store, writer =>
          Effect.gen(function* () {
            yield* eventually(
              'the feed',
              Effect.sync(() => writer.role.feed.uploadedThrough() >= writer.role.writer.journal.lastSequence()),
            );
            faults.put = key =>
              EffectString.startsWith(CHANGE_FEED_PREFIX)(key) ? Effect.fail('the store is down') : Effect.void;
            for (let index = 0; index < 12; index += 1)
              yield* writer.remember('handoff', `lost-${index}`, `A handoff that the feed never got, ${index}.`);
          }),
        );
        // The first start on the new volume ends before any share is served.
        yield* Effect.scoped(
          startTeamMemoryWriterRole({
            git: git.runner,
            metrics: makeTeamMemoryMetrics(),
            objectStore,
            runtime: {account: 'local', agentContextHome: `${root}/new-volume`, agentId: 'threadnote', user: USER},
          }),
        );
        const second = yield* start('new-volume');
        yield* eventually(
          'the resumed purge to wait for the remote',
          Effect.sync(() => second.role.purges.status(id)?.waitingFor === 'git-remote'),
        );
        const laptop = yield* laptopClone(root, remote);
        yield* laptopWrites(laptop, file('laptop-note'), laptopNote('The laptop wrote this meanwhile.'));
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
        git.state.onPush = undefined;
        yield* eventually('the purge', finished(second.role, id));
        expect(second.role.purges.status(id)).toMatchObject({state: 'success'});
        yield* eventually('the share to settle', settled(second));
        expect(yield* second.read(`${ROOT}/${file('laptop-note')}`)).toContain('The laptop wrote this meanwhile.');
        expect(yield* leaksIn(bucket)).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'loads what a laptop pushed meanwhile when the newest snapshot lacks the held share',
    () =>
      Effect.gen(function* () {
        const context = yield* setup();
        const {git, objectStore, remote, root, start} = context;
        // The purge holds the share and did not fetch yet, so no store sync marker is set.
        const id = yield* stopAtThePush(context, objectStore, () =>
          Effect.sync(() => {
            git.state.onRun = args =>
              Effect.succeed(args[0] === 'fetch' ? gitResult('', 128, 'fatal: no route') : undefined);
          }),
        );
        // This start serves no share, so its snapshot has none, and the next start only journals the files of HEAD.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const role = yield* startTeamMemoryWriterRole({
              git: git.runner,
              metrics: makeTeamMemoryMetrics(),
              objectStore,
              runtime: {account: 'local', agentContextHome: `${root}/writer`, agentId: 'threadnote', user: USER},
            });
            yield* role.snapshots.publish;
          }),
        );
        const laptop = yield* laptopClone(root, remote);
        yield* laptopWrites(laptop, file('laptop-note'), laptopNote('The laptop wrote this meanwhile.'));
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
        git.state.onPush = undefined;
        git.state.onRun = undefined;
        const second = yield* start();
        yield* eventually('the purge', finished(second.role, id));
        expect(second.role.purges.status(id)).toMatchObject({state: 'success'});
        yield* eventually('the share to settle', settled(second));
        expect(yield* second.read(`${ROOT}/${file('laptop-note')}`)).toContain('The laptop wrote this meanwhile.');
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'reports a file with the same content after a stop right after the push',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const {objectStore, remote, root, start} = yield* setup();
        const {faults, store} = makeFaultStore(objectStore);
        const reached = yield* Deferred.make<void>();
        const id = yield* Effect.scoped(
          Effect.gen(function* () {
            const writer = yield* start('writer', [], store);
            yield* writeLeakedNote(writer);
            const laptop = yield* laptopClone(root, remote);
            yield* laptopWrites(laptop, file('twin-note'), yield* fs.readFileString(`${laptop}/${LEAKED}`));
            yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
            faults.put = (key, body) =>
              EffectString.startsWith(PURGE_PREFIX)(key) &&
              EffectString.includes('"pushed"')(new TextDecoder().decode(body))
                ? Effect.andThen(Deferred.succeed(reached, undefined), Effect.never)
                : Effect.void;
            const started = yield* writer.role.purges.start({reason: REASON, target: LEAKED_URI});
            yield* Deferred.await(reached);
            return started.id;
          }),
        );
        const second = yield* start();
        yield* eventually('the purge', finished(second.role, id));
        expect(yield* gitLeaks(remote, 'reachable')).not.toEqual([]);
        expect(second.role.purges.status(id)).toMatchObject({
          hint: expect.stringContaining('same content'),
          state: 'partial',
        });
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'still reports an uncommitted file of another memory when it releases the share',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const context = yield* setup();
        const {git, objectStore, start} = context;
        let worktree = '';
        const id = yield* stopAtThePush(context, objectStore, writer =>
          Effect.sync(() => {
            worktree = writer.worktree;
          }),
        );
        git.state.onPush = undefined;
        const note = file('before-note');
        const torn = `${worktree}/${note}`;
        yield* fs.writeFileString(torn, 'a torn write');
        const second = yield* start();
        yield* eventually('the purge', finished(second.role, id));
        expect(second.role.purges.status(id)).toMatchObject({state: 'success'});
        yield* eventually(
          'the status of the uncommitted file',
          Effect.map(second.role.writer.shareStatuses, statuses => statuses[0]?.reason === 'unresolved-files'),
        );
        expect((yield* second.role.writer.shareStatuses)[0]).toMatchObject({unresolvedFiles: [note]});
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'reports another branch that holds the memory after a stop between the push and the cleanup',
    () =>
      Effect.gen(function* () {
        const {git, remote, start} = yield* setup();
        const reached = yield* Deferred.make<void>();
        const id = yield* Effect.scoped(
          Effect.gen(function* () {
            const writer = yield* start();
            yield* writeLeakedNote(writer);
            yield* gitIn(remote, 'branch', 'old-copy', 'main');
            git.state.onPush = (args, worktree) =>
              isForced(args)
                ? Effect.andThen(
                    Effect.orDie(git.real.run(worktree, args, undefined)),
                    Effect.andThen(Deferred.succeed(reached, undefined), Effect.never),
                  )
                : noAnswer;
            const started = yield* writer.role.purges.start({reason: REASON, target: LEAKED_URI});
            yield* Deferred.await(reached);
            return started.id;
          }),
        );
        git.state.onPush = undefined;
        const second = yield* start();
        yield* eventually('the purge', finished(second.role, id));
        expect(second.role.purges.status(id)).toMatchObject({state: 'partial'});
        expect(yield* gitLeaks(second.worktree, 'all')).toEqual([]);
        yield* gitIn(remote, 'branch', '-D', 'old-copy');
        expect(yield* purge(second, id)).toMatchObject({state: 'success'});
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'hands the share to the next unfinished purge',
    () =>
      Effect.gen(function* () {
        const context = yield* setup();
        const {git, objectStore, remote, start} = context;
        const id = yield* stopAtThePush(context, objectStore, () => Effect.void);
        git.state.onPush = undefined;
        // An intent whose failure could not be recorded anywhere.
        const other = `tp-${EffectString.repeat(24)('b')}`;
        const key = `${PURGE_PREFIX}${id}.json`;
        const first = decodeRecord(new TextDecoder().decode(yield* objectStore.get(key)));
        yield* objectStore.put(
          `${PURGE_PREFIX}${other}.json`,
          new TextEncoder().encode(
            JSON.stringify({
              ...first,
              done: [],
              entries: [{pathHash: sharePurgePathHash(file('after-note')), versions: []}],
              id: other,
              mode: 'path',
            }),
          ),
        );
        const second = yield* start();
        for (const each of [id, other]) {
          yield* eventually(`purge ${each}`, finished(second.role, each));
          expect(second.role.purges.status(each)).toMatchObject({state: 'success'});
        }
        expect(yield* remoteHas(remote, file('after-note'))).toBe(false);
        yield* eventually('the share to settle', settled(second));
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'deletes a handoff that the lost volume purged, and never restores it',
    () =>
      Effect.gen(function* () {
        const {bucket, objectStore, root, start} = yield* setup();
        const {faults, store} = makeFaultStore(objectStore);
        const reached = yield* Deferred.make<void>();
        const started = yield* Effect.scoped(
          Effect.gen(function* () {
            const writer = yield* start('writer', [], store);
            const uri = String((yield* writer.remember('handoff', 'leaked-handoff', SECRET)).memoryUri);
            yield* writer.role.snapshots.publish;
            // Neither the delete nor its step reaches the object store.
            faults.put = key =>
              EffectString.startsWith(CHANGE_FEED_PREFIX)(key)
                ? Effect.never
                : EffectString.startsWith(PURGE_PREFIX)(key)
                  ? Effect.gen(function* () {
                      const id = EffectString.slice(PURGE_PREFIX.length, -'.json'.length)(key);
                      if (writer.role.purges.status(id)?.steps.delete !== 'done') return;
                      yield* Deferred.succeed(reached, undefined);
                      return yield* Effect.never;
                    })
                  : Effect.void;
            const {id} = yield* writer.role.purges.start({reason: REASON, target: uri});
            yield* Deferred.await(reached);
            return {id, uri};
          }),
        );
        // Every write of the new volume into its store, so a handoff that is restored and then deleted shows.
        const base = yield* ResourceStore;
        const written: string[] = [];
        const second = yield* start('new-volume').pipe(
          Effect.provideService(ResourceStore, {
            ...base,
            write: (location, uri, content, options) =>
              Effect.andThen(
                Effect.sync(() => written.push(`${uri} ${content}`)),
                base.write(location, uri, content, options),
              ),
          }),
        );
        yield* eventually('the purge', finished(second.role, started.id));
        expect(second.role.purges.status(started.id)).toMatchObject({kind: 'handoff', state: 'success'});
        expect(EffectArray.filter(written, EffectString.includes('kumquat'))).toEqual([]);
        expect(yield* second.read(started.uri)).not.toContain('kumquat');
        expect(yield* leaksIn(bucket)).toEqual([]);
        expect(yield* leaksIn(`${root}/new-volume`)).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );
});

describe('purge registry', () => {
  effectIt.effect('a restored handoff is purged by the time of its record, or by its digest', () =>
    Effect.gen(function* () {
      const uri = `threadnote://user/${USER}/memories/handoffs/active/mobile-app/leaked-handoff.md`;
      const digest = sharePurgedVersion(uri, SECRET);
      const registry = yield* makeTeamMemoryPurgeRegistry;
      const record = decodeRecord(
        JSON.stringify({
          done: ['drained'],
          entries: [{pathHash: sharePurgePathHash(uri), versions: [digest]}],
          id: `tp-${EffectString.repeat(24)('c')}`,
          kind: 'handoff',
          mode: 'path',
          startedAt: 10,
          trigger: 'operator',
          uriHash: EffectString.repeat(64)('c'),
        }),
      );
      registry.set(record);
      registry.arm(record.id);
      expect(registry.isPurgedHandoff(uri, 'An unknown older version.', 1, 9)).toBe(true);
      expect(registry.isPurgedHandoff(uri, 'Written during the purge.', 2, 11)).toBe(false);
      expect(registry.isPurgedHandoff(uri, SECRET, 2, 11)).toBe(true);
      // After a volume loss the purge names only its versions, and a known delete record ends its reach.
      registry.set({...record, mode: 'versions', sequence: 5});
      expect(registry.isPurgedHandoff(uri, 'An unknown older version.', 1, 9)).toBe(false);
      expect(registry.isPurgedHandoff(uri, SECRET, 5, 11)).toBe(true);
      expect(registry.isPurgedHandoff(uri, SECRET, 6, 12)).toBe(false);
    }),
  );
});

describe('purge index compaction', () => {
  effectIt.effect('no page keeps a row that a connection without secure_delete deleted', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'purge-compaction-'});
      yield* fs.makeDirectory(`${home}/indexes/lexical`, {recursive: true});
      const file = `${home}/indexes/lexical/active.sqlite`;
      const open = <A>(use: (database: Database) => A, name = file) =>
        Effect.acquireUseRelease(
          Effect.sync(() => new Database(name)),
          database => Effect.sync(() => use(database)),
          database => Effect.sync(() => database.close()),
        );
      const rows = (database: Database) => ({
        changes: database.query('SELECT * FROM changes').all(),
        documents: database.query('SELECT * FROM documents ORDER BY id').all(),
        postings: database.query('SELECT * FROM postings').all(),
        schema: database
          .query("SELECT name, sql FROM sqlite_master WHERE name NOT LIKE 'threadnote%' ORDER BY name")
          .all(),
        search: database.query("SELECT rowid FROM search WHERE search MATCH 'kep'").all(),
      });
      const before = yield* open(database => {
        database.run('PRAGMA journal_mode = WAL');
        database.run('PRAGMA secure_delete = OFF');
        database.run('CREATE TABLE documents (id INTEGER PRIMARY KEY, uri TEXT UNIQUE NOT NULL, body TEXT)');
        database.run(
          'CREATE TABLE postings (term TEXT, document_id INTEGER REFERENCES documents(id) ON DELETE CASCADE, PRIMARY KEY (term, document_id)) WITHOUT ROWID',
        );
        database.run('CREATE TABLE changes (count INTEGER NOT NULL)');
        database.run('INSERT INTO changes VALUES (0)');
        database.run(
          'CREATE TRIGGER documents_deleted AFTER DELETE ON documents BEGIN UPDATE changes SET count = count + 1; END',
        );
        database.run(
          "CREATE VIRTUAL TABLE search USING fts5(body, content = '', contentless_delete = 1, tokenize = 'trigram')",
        );
        // Small rows share their pages with the row that goes.
        for (let id = 1; id <= 40; id += 1) {
          const text = id % 10 === 0 ? 'zanzibar kumquat' : `kept text ${id}`;
          database.query('INSERT INTO documents VALUES (?, ?, ?)').run(id, `note-${id}`, text);
          database.query('INSERT INTO postings VALUES (?, ?)').run(id % 10 === 0 ? `kumquat${id}` : `kept${id}`, id);
          database.query('INSERT INTO search (rowid, body) VALUES (?, ?)').run(id, text);
        }
        database.run('DELETE FROM postings WHERE document_id % 10 = 0');
        database.run('DELETE FROM search WHERE rowid % 10 = 0');
        database.run('DELETE FROM documents WHERE id % 10 = 0');
        database.query('PRAGMA wal_checkpoint(TRUNCATE)').all();
        return rows(database);
      });
      // The rows that prepare a vector generation hold the text of each memory.
      yield* fs.makeDirectory(`${home}/indexes/vectors`, {recursive: true});
      const vectors = `${home}/indexes/vectors/active.sqlite`;
      yield* open(database => {
        database.run('PRAGMA secure_delete = OFF');
        database.run('CREATE TABLE idle_recall_targets (generation TEXT)');
        database.run('CREATE TABLE idle_recall_chunks (generation TEXT, uri TEXT, text TEXT)');
        database.run('CREATE TABLE vector_generations (generation TEXT, state TEXT)');
        database.run(
          'CREATE TRIGGER chunks_dropped AFTER DELETE ON idle_recall_targets BEGIN DELETE FROM idle_recall_chunks WHERE generation = old.generation; END',
        );
        for (const [generation, uri, text] of [
          ['g1', 'purged', 'persimmon'],
          ['g2', 'kept', 'kept text'],
        ] as const) {
          database.query('INSERT INTO idle_recall_targets VALUES (?)').run(generation);
          database.query('INSERT INTO idle_recall_chunks VALUES (?, ?, ?)').run(generation, uri, text);
          database.query("INSERT INTO vector_generations VALUES (?, 'building')").run(generation);
        }
      }, vectors);
      expect(yield* leaksIn(home)).toHaveLength(3);
      const size = (yield* fs.stat(file)).size;

      yield* compactTeamMemoryIndexes(
        home,
        uri => uri === 'purged',
        () => Effect.void,
      );
      expect(yield* leaksIn(home)).toEqual([]);
      expect(yield* open(rows)).toEqual(before);
      expect(
        yield* open(database => database.query('SELECT generation FROM vector_generations').all(), vectors),
      ).toEqual([{generation: 'g2'}]);
      // A reader can have the file mapped, so it never gets smaller.
      expect((yield* fs.stat(file)).size).toBeGreaterThanOrEqual(size);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('an old generation that lists a memory which exists again is removed', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'purge-compaction-'});
      const root = `${home}/indexes/lexical`;
      yield* fs.makeDirectory(root, {recursive: true});
      for (const name of ['active.sqlite', 'old.sqlite'])
        yield* Effect.acquireUseRelease(
          Effect.sync(() => new Database(`${root}/${name}`)),
          database =>
            Effect.sync(() => {
              database.run('CREATE TABLE documents (id INTEGER PRIMARY KEY, uri TEXT)');
              database.run("INSERT INTO documents VALUES (1, 'reborn')");
            }),
          database => Effect.sync(() => database.close()),
        );
      yield* fs.writeFileString(`${root}/active.pointer.json`, JSON.stringify({database: 'active.sqlite'}));
      yield* compactTeamMemoryIndexes(
        home,
        () => false,
        () => Effect.void,
        new Set(),
        uri => uri === 'reborn',
      );
      expect(yield* fs.exists(`${root}/active.sqlite`)).toBe(true);
      expect(yield* fs.exists(`${root}/old.sqlite`)).toBe(false);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('the first database of a scope without a pointer is in use', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'purge-compaction-'});
      const root = `${home}/indexes/lexical`;
      yield* fs.makeDirectory(`${root}/generations`, {recursive: true});
      const [active, inactive] = EffectArray.map([false, true], recallIndexDatabaseFilename);
      const files = [active, inactive, 'generations/new.sqlite', 'generations/old.sqlite'];
      for (const name of files)
        yield* Effect.acquireUseRelease(
          Effect.sync(() => new Database(`${root}/${name}`)),
          database =>
            Effect.sync(() => {
              database.run('CREATE TABLE documents (id INTEGER PRIMARY KEY, uri TEXT)');
              if (name === active) database.run("INSERT INTO documents VALUES (1, 'reborn')");
            }),
          database => Effect.sync(() => database.close()),
        );
      const pointer = `${root}/${EffectString.replace('.sqlite', '.pointer.json')(inactive)}`;
      yield* fs.writeFileString(pointer, JSON.stringify({database: 'generations/new.sqlite'}));
      const left = (afterRewrite: boolean) =>
        Effect.andThen(
          compactTeamMemoryIndexes(
            home,
            () => false,
            () => Effect.void,
            new Set(),
            uri => uri === 'reborn',
            afterRewrite,
          ),
          Effect.filter(files, name => fs.exists(`${root}/${name}`)),
        );
      expect(yield* left(false)).toEqual(files);
      // A rewrite of the history removes every old generation.
      expect(yield* left(true)).toEqual([active, 'generations/new.sqlite']);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('a rewrite keeps the vector generation in use, and its cleanup ends', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'purge-compaction-'});
      const config = {account: 'local', agentContextHome: home, user: USER};
      const memory = `${home}/data/local/resources/repos/threadnote/document.md`;
      yield* fs.makeDirectory(`${home}/data/local/resources/repos/threadnote`, {recursive: true});
      yield* fs.writeFileString(memory, `# Document\n\n${SECRET}\n`);
      yield* loadRecallIndexData(config, {includeInactive: false});
      const manifest = EffectArray.findFirst(BUILTIN_MODEL_MANIFESTS, ({role}) => role === 'embedding').pipe(
        Option.getOrThrow,
      );
      yield* selectLocalModel(home, yield* LocalModelCatalog, 'embedding', manifest.id);
      const installed = {
        bytes: 1,
        installed: true,
        modelId: manifest.id,
        partialBytes: 0,
        path: '/fake',
        verified: true,
      };
      const step = stepRecallVectorPreparation(config, manifest, Effect.succeed(true)).pipe(
        Effect.provideService(
          LocalModelStore,
          LocalModelStore.of({
            install: () => Effect.die('unexpected install'),
            path: () => installed.path,
            remove: () => Effect.succeed(false),
            status: () => Effect.succeed(installed),
            verify: () => Effect.succeed(installed),
          }),
        ),
        Effect.provideService(
          LocalModelRuntime,
          LocalModelRuntime.of({
            diagnostics: Effect.succeed({backend: 'fake', buildType: 'prebuilt', cpuMathCores: 1}),
            embedMany: ({inputs}) =>
              Effect.succeed(
                EffectArray.map(inputs, () =>
                  EffectArray.makeBy('dimensions' in manifest ? manifest.dimensions : 1, index => (index ? 0 : 1)),
                ),
              ),
            generate: () => Effect.die('unexpected generation'),
            rerank: () => Effect.die('unexpected rerank'),
          }),
        ),
      );
      const vectors = `${home}/indexes/vectors/${manifest.id}/${vectorIndexDatabaseFilename()}`;
      const state = Effect.acquireUseRelease(
        Effect.sync(() => new Database(vectors, {readonly: true})),
        database =>
          Effect.sync(() => ({
            pointer: database.query('SELECT generation FROM vector_pointer').all(),
            ready: database.query("SELECT generation FROM vector_generations WHERE state = 'ready'").all(),
            text: database
              .query<{readonly n: number}, []>(
                'SELECT (SELECT COUNT(*) FROM idle_recall_chunks) + (SELECT COUNT(*) FROM idle_recall_metadata) + (SELECT COUNT(*) FROM idle_recall_documents) AS n',
              )
              .get()?.n,
          })),
        database => Effect.sync(() => database.close()),
      );
      // The generation is ready and in use, but its text rows are not removed yet.
      let result = yield* step;
      for (let turn = 0; turn < 500 && result.phase !== 'retire'; turn += 1) result = yield* step;
      const before = yield* state;
      const generation = result.generation;
      expect(before.pointer).toEqual([{generation}]);
      expect(before.text).toBeGreaterThan(0);
      yield* compactTeamMemoryIndexes(
        home,
        () => false,
        () => Effect.void,
        new Set(),
        () => false,
        true,
      );
      expect(yield* state).toEqual({...before, text: 0});
      expect(yield* leaksIn(`${home}/indexes/vectors`)).toEqual([]);
      // The same build ends without a change of a memory.
      for (let turn = 0; turn < 50 && result.state !== 'current'; turn += 1) result = yield* step;
      expect(result).toMatchObject({generation, state: 'current'});
      expect(yield* state).toEqual({...before, text: 0});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'a reader that holds the log repeats the checkpoint, and not the rewrite',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'purge-compaction-'});
        yield* fs.makeDirectory(`${home}/indexes/lexical`, {recursive: true});
        const file = `${home}/indexes/lexical/active.sqlite`;
        const reader = yield* Effect.acquireRelease(
          Effect.sync(() => new Database(file)),
          database => Effect.sync(() => database.close()),
        );
        reader.run('PRAGMA journal_mode = WAL');
        reader.run('CREATE TABLE documents (id INTEGER PRIMARY KEY, uri TEXT)');
        reader.run("INSERT INTO documents VALUES (1, 'kept')");
        reader.run('BEGIN');
        reader.query('SELECT * FROM documents').all();
        const rewritten = new Set<string>();
        const compact = compactTeamMemoryIndexes(
          home,
          () => false,
          () => Effect.void,
          rewritten,
        );
        const logSize = Effect.map(fs.stat(`${file}-wal`), info => info.size);
        expect(yield* Effect.flip(compact)).toMatchObject({message: 'index-checkpoint-busy'});
        const size = yield* logSize;
        expect(yield* Effect.flip(compact)).toMatchObject({message: 'index-checkpoint-busy'});
        expect(yield* logSize).toBe(size);
        reader.run('COMMIT');
        yield* compact;
        expect(Number(yield* logSize)).toBe(0);
      }).pipe(provideTestLayer(ApplicationLayer)),
    60_000,
  );
});

describe('purge fetch', () => {
  effectIt.effect('counts the refs that the remote shows but does not serve', () =>
    Effect.gen(function* () {
      const sha = EffectString.repeat(40)('a');
      const names = ['heads/main', 'tags/v1', 'pull/1/head', 'pull/2/head', 'changes/3'];
      const fetches: string[] = [];
      const git = yield* makePurgeGit({
        commit: () => Effect.succeed([]),
        runBytes: () =>
          Effect.succeed({
            exitCode: 0,
            stderr: '',
            stdout: new TextEncoder().encode(
              EffectArray.join(
                EffectArray.map(names, name => `${sha}\trefs/${name}\n`),
                '',
              ),
            ),
          }),
        run: (_worktree, args) =>
          Effect.sync(() => {
            if (args[0] === 'fetch') fetches.push(args.at(-1) ?? '');
            return args[0] === 'fetch' && EffectString.includes('pull')(args.at(-1) ?? '')
              ? gitResult('', 128, 'fatal: not our ref')
              : gitResult(`${sha}\n`);
          }),
      });
      const lane = yield* makeLane({id: SHARE, worktree: '/worktree'}, USER, effect => effect, 1);
      expect(yield* git.fetch(lane, 'main')).toEqual({head: sha, unproved: 2});
      expect(fetches.slice(1)).toEqual([
        '+refs/pull/*:refs/threadnote/purge/other/pull/*',
        '+refs/changes/*:refs/threadnote/purge/other/changes/*',
      ]);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('counts a ref list that is too long as not checked', () =>
    Effect.gen(function* () {
      const sha = EffectString.repeat(40)('a');
      const tooLong = Effect.fail(
        CommandOutputLimitExceeded.make({args: [], executable: 'git', maxOutputBytes: 1, message: 'too long'}),
      );
      const git = yield* makePurgeGit({
        commit: () => Effect.succeed([]),
        run: (_worktree, args) => (args[0] === 'ls-remote' ? tooLong : Effect.succeed(gitResult(`${sha}\n`))),
        runBytes: () => tooLong,
      });
      const lane = yield* makeLane({id: SHARE, worktree: '/worktree'}, USER, effect => effect, 1);
      expect(yield* git.fetch(lane, 'main')).toEqual({head: sha, unproved: 1});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});

describe('the proof of a rewrite', () => {
  effectIt.live('finds a lost commit and a lost file of another person', () =>
    Effect.gen(function* () {
      const {remote, root} = yield* setup();
      const clone = yield* laptopClone(root, remote);
      yield* laptopWrites(clone, LEAKED, laptopNote(SECRET, 'leaked-note'));
      yield* laptopWrites(clone, file('other-note'), laptopNote('A note of another person.'));
      const lost = yield* gitIn(clone, 'rev-parse', 'HEAD');
      yield* laptopWrites(clone, file('last-note'), laptopNote('The last note.'));
      const real = yield* makeDefaultShareGitRunner();
      const rewrite = (edit: (stream: string) => string, target = LEAKED) =>
        Effect.gen(function* () {
          const git = yield* makePurgeGit({
            ...real,
            runBytes: (worktree, args, input, options) =>
              real.runBytes(
                worktree,
                args,
                args[0] === 'fast-import' && input !== undefined && typeof input !== 'string'
                  ? edit(new TextDecoder().decode(input))
                  : input,
                options,
              ),
          });
          const base = yield* gitIn(clone, 'rev-parse', 'HEAD');
          return yield* git.rewrite(clone, base, [
            {digests: new Set(), mode: 'path', path: target, uri: `${ROOT}/${target}`},
          ]);
        });
      const withoutFile = (stream: string) =>
        EffectString.replace(/M 100644 [0-9a-f]+ \S*other-note\.md\n/u, '')(stream);
      const withoutCommit = (stream: string) => {
        const blocks = EffectString.split(/(?=^commit )/mu)(stream);
        const index = EffectArray.findFirstIndex(blocks, EffectString.includes(`original-oid ${lost}`));
        const block = blocks[Option.getOrThrow(index)] ?? '';
        const mark = /^mark (:\d+)$/mu.exec(block)?.[1] ?? '';
        const parent = /^from (\S+)$/mu.exec(block)?.[1] ?? '';
        return EffectString.replace(
          `from ${mark}\n`,
          `from ${parent}\n`,
        )(
          EffectArray.join(
            EffectArray.filter(blocks, candidate => candidate !== block),
            '',
          ),
        );
      };
      for (const edit of [withoutFile, withoutCommit])
        expect(yield* Effect.flip(rewrite(edit))).toMatchObject({message: 'git-rewrite-unproved'});
      const {tip} = yield* rewrite(stream => stream);
      expect(yield* gitIn(clone, 'ls-tree', '-r', '--name-only', tip)).toContain('other-note');
      // A file that the first commit of the history has.
      const seed = file('release-train');
      expect(yield* gitIn(clone, 'log', '--format=%P', '--', seed)).toBe('');
      const first = yield* rewrite(stream => stream, seed);
      expect(yield* gitIn(clone, 'log', '--oneline', first.tip, '--', seed)).toBe('');
      expect(yield* gitIn(clone, 'rev-list', '--count', first.tip)).toBe(
        yield* gitIn(clone, 'rev-list', '--count', 'HEAD'),
      );
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});

describe('the reads of other refs', () => {
  effectIt.effect('have a time limit: a purge then reads the share alone, and its cleanup counts the other refs', () =>
    Effect.gen(function* () {
      const {git: controlled, remote, root} = yield* setup();
      const clone = yield* laptopClone(root, remote);
      const git = yield* makePurgeGit(controlled.runner);
      const lane = yield* makeLane({id: SHARE, worktree: clone}, USER, effect => effect, 1);
      const seed = file('release-train');
      const afterHanging = <A, E, R>(option: string, read: Effect.Effect<A, E, R>) =>
        Effect.gen(function* () {
          const reading = yield* Deferred.make<void>();
          controlled.state.onRun = args =>
            args.includes(option) ? Effect.andThen(Deferred.succeed(reading, undefined), Effect.never) : noAnswer;
          const fiber = yield* Effect.forkChild(read);
          yield* Deferred.await(reading);
          yield* TestClock.adjust('10 seconds');
          return yield* Fiber.join(fiber);
        });
      const held = yield* afterHanging(
        '--remotes=origin',
        git.heldVersions(clone, 'HEAD', [{digests: new Set(), mode: 'path', path: seed, uri: `${ROOT}/${seed}`}]),
      );
      expect(held.refsUnread).toBe(true);
      expect(held.versions.get(seed)).toHaveLength(1);
      const clean = git.removeOldObjects(lane, 'main', () => false, []);
      expect(yield* afterHanging('^refs/heads/main', clean)).toMatchObject({otherRefs: true, returned: false});
      controlled.state.onRun = undefined;
      expect(yield* clean).toMatchObject({otherRefs: false});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});

describe('the reader of Git changes', () => {
  effectIt.live('reads every file of a commit, also after a path with a control character', () =>
    Effect.gen(function* () {
      const {remote, root} = yield* setup();
      const clone = yield* laptopClone(root, remote);
      const fs = yield* FileSystem.FileSystem;
      const names = ['\x01a', 'b\x01c', 'd\ne', 'last'];
      for (const name of names) yield* fs.writeFileString(`${clone}/${name}`, name);
      yield* gitIn(clone, 'add', '.');
      yield* gitIn(clone, 'commit', '--quiet', '-m', 'control characters');
      const git = yield* makePurgeGit(yield* makeDefaultShareGitRunner());
      const commit = yield* gitIn(clone, 'rev-parse', 'HEAD');
      const found = yield* git.changes(clone, ['HEAD']);
      expect(
        EffectArray.map(
          EffectArray.filter(found, change => change.commit === commit),
          change => change.path,
        ).sort(),
      ).toEqual(names);
      expect(found.length).toBeGreaterThan(names.length);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});

describe('the reader of Git blobs', () => {
  effectIt.live('reads the versions of a path in parts, and a large one alone', () =>
    Effect.gen(function* () {
      const {remote, root} = yield* setup();
      const clone = yield* laptopClone(root, remote);
      const mebibyte = 1024 * 1024;
      for (const letter of ['a', 'b', 'c'])
        yield* laptopWrites(clone, LEAKED, EffectString.repeat(5 * mebibyte)(letter));
      const real = yield* makeDefaultShareGitRunner();
      const outputs: number[] = [];
      const git = yield* makePurgeGit({
        ...real,
        runBytes: (worktree, args, input, options) =>
          Effect.tap(real.runBytes(worktree, args, input, options), result =>
            Effect.sync(() => outputs.push(result.stdout.length)),
          ),
      });
      const found = yield* git.versionsOf(clone, ['HEAD'], {path: LEAKED, uri: LEAKED_URI});
      expect(found.blobs.size).toBe(3);
      expect(Math.max(...outputs)).toBeLessThan(6 * mebibyte);

      const ids: string[] = [];
      for (const text of ['one', 'two', 'four-five', 'a text that is over the limit'])
        ids.push(parseGitSha(yield* real.run(clone, ['hash-object', '-w', '--stdin'], text)) ?? '');
      const read: (string | undefined)[] = [];
      const calls: string[] = [];
      const reader = {
        ...real,
        runBytes: (...call: Parameters<typeof real.runBytes>) => {
          if (call[1][1] === '--batch') calls.push(String(call[2]));
          return real.runBytes(...call);
        },
      };
      yield* readGitBlobs(
        reader,
        clone,
        ids,
        (_blob, content) =>
          Effect.sync(() => read.push(content === undefined ? undefined : new TextDecoder().decode(content))),
        {blob: 20, group: 6},
      );
      expect(EffectArray.sort(EffectArray.filter(read, Predicate.isNotUndefined), Order.String)).toEqual([
        'four-five',
        'one',
        'two',
      ]);
      expect(read).toContain(undefined);
      expect(calls).toEqual([`${ids[0]}\n${ids[1]}\n`, `${ids[2]}\n`]);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});

describe('the attributes of a share clone', () => {
  effectIt.live('an existing clone with a line ending rule gets the bytes of Git and no new change', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const {remote, root} = yield* setup();
      const laptop = yield* laptopClone(root, remote);
      yield* laptopWrites(laptop, file('kept-note'), laptopNote('A note.'));
      yield* laptopWrites(laptop, file('edited-note'), laptopNote('Another note.'));
      yield* laptopWrites(laptop, '.gitattributes', '*.md text eol=crlf\n');
      yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
      const clone = yield* laptopClone(root, remote, 'clone');
      expect(yield* fs.readFileString(`${clone}/${file('kept-note')}`)).toContain('\r\n');
      yield* fs.writeFileString(`${clone}/${file('edited-note')}`, 'A local change.\n');
      const real = yield* makeDefaultShareGitRunner();
      // The default output limit of a command, smaller here, must stop neither the file list nor the contents.
      const limited = <A extends {readonly stdout: string | Uint8Array}>(
        result: Effect.Effect<A, unknown>,
        limit: number,
      ) =>
        Effect.filterOrFail(
          result,
          output => output.stdout.length <= limit,
          () => 'output-limit',
        );
      const git = {
        run: (...call: Parameters<typeof real.run>) => limited(real.run(...call), 150),
        runBytes: (...call: Parameters<typeof real.runBytes>) =>
          limited(real.runBytes(...call), call[3]?.maxOutputBytes ?? 150),
      };
      yield* ignoreShareAttributes(git, clone);
      expect(yield* fs.readFileString(`${clone}/${file('kept-note')}`)).toBe(laptopNote('A note.'));
      expect(yield* fs.readFileString(`${clone}/${file('edited-note')}`)).toBe('A local change.\n');
      expect(yield* gitIn(clone, 'status', '--porcelain')).toBe(`M ${file('edited-note')}`);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});

describe('purge push classes', () => {
  const push = (line: string, stderr = '') =>
    classifyPurgePush({exitCode: 1, stderr, stdout: `To /remote\n!\tabc:refs/heads/main\t${line}\nDone\n`});

  effectIt('a moved head, a branch rule, another refusal and an unreachable remote are four classes', () => {
    expect(push('[rejected] (stale info)')).toBe('lease');
    expect(push('[rejected] (fetch first)')).toBe('lease');
    expect(push('[remote rejected] (pre-receive hook declined)')).toBe('rule');
    expect(push('[remote rejected] (protected branch hook declined)')).toBe('rule');
    expect(push('[remote rejected] (non-fast-forward)')).toBe('rule');
    expect(push('[remote rejected] (cannot lock ref)')).toBe('lease');
    expect(push('[remote rejected] (internal server error)')).toBe('refused');
    expect(push('[remote rejected] (deletion prohibited)')).toBe('refused');
    // Text of a remote hook never decides.
    expect(classifyPurgePush({exitCode: 128, stderr: 'fatal: protected branch', stdout: ''})).toBe('unavailable');
    expect(classifyPurgePush({exitCode: 0, stderr: '', stdout: ''})).toBe('ok');
  });

  effectIt('the history filter puts the deletions of a commit before its other changes', () => {
    const commit = (changes: string) => `commit refs/x\noriginal-oid c1\ndata 1\na${changes}\n`;
    const filtered = filterFastExport(
      new TextEncoder().encode(`${commit('M 100644 b1 a/b\nD a\n')}${commit('M 100644 b2 c\n')}done\n`),
      () => false,
      (_commit, text) => text,
    );
    expect(new TextDecoder().decode(filtered)).toBe(
      `${commit('D a\nM 100644 b1 a/b\n')}${commit('M 100644 b2 c\n')}done\n`,
    );
  });

  effectIt('the history filter changes only the named file and message', () => {
    const message = 'cloud: store a/secret.md\nM 100644 feed a/secret.md\n';
    const stream = `reset refs/x\ncommit refs/x\nmark :1\noriginal-oid c1\nauthor A <a@x> 1 +0000\ncommitter A <a@x> 1 +0000\ndata ${message.length}\n${message}M 100644 b1 a/secret.md\nM 100644 b2 a/other.md\nM 100644 b1 "a/s\\303\\251.md"\n\ndone\n`;
    const filtered = new TextDecoder().decode(
      filterFastExport(
        new TextEncoder().encode(stream),
        (path, blob) => path === 'a/secret.md' && blob === 'b1',
        (commit, text) =>
          commit === 'c1' ? EffectString.replace('cloud: store a/secret.md', 'cloud: gone')(text) : text,
      ),
    );
    expect(filtered).toBe(
      EffectString.replace(
        'M 100644 b1 a/secret.md\n',
        '',
      )(
        EffectString.replace(
          `data ${message.length}\ncloud: store a/secret.md`,
          `data ${message.length - 13}\ncloud: gone`,
        )(stream),
      ),
    );
  });
});
