import {it as effectIt} from '@effect/vitest';
import {
  Array as EffectArray,
  Console,
  Deferred,
  Duration,
  Effect,
  Exit,
  FileSystem,
  Logger,
  Predicate,
  Queue,
  Scope,
  String as EffectString,
} from 'effect';
import {TestClock} from 'effect/testing';
import * as BunHttpServer from '@effect/platform-bun/BunHttpServer';
import {describe, expect} from 'vitest';
import {CommandOutputLimitExceeded} from '@threadnote/platform/command';
import {ResourceStore} from '@threadnote/store/resource-store';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {
  decodeSharePurgeTombstones,
  encodeSharePurgeTombstones,
  SHARE_PURGE_TOMBSTONE_FILE,
  sharePurgedVersion,
  sharePurgePathHash,
} from '@threadnote/threadnote/share/purge_tombstone';
import {
  issueTeamMemoryAdminToken,
  makeTeamMemoryAdminHandler,
  requestTeamMemoryPurge,
  requestTeamMemoryPurgeStatus,
  TEAM_MEMORY_ADMIN_HOST,
} from '@threadnote/threadnote/team_memory_server/admin';
import {changeFeedKey} from '@threadnote/threadnote/team_memory_server/change_feed';
import {PURGE_PREFIX, type TeamMemoryPurgeRefused} from '@threadnote/threadnote/team_memory_server/purge';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {gitIn, gitResult, makeBareShareRemote} from '../helpers/team-memory-server.js';
import {
  eventually,
  feedRecords,
  noAnswer,
  remoteHas,
  ROOT,
  SEED,
  SHARE,
  uploadedThrough,
  USER,
} from '../helpers/team-memory-writer.js';
import {
  file,
  finished,
  forcedPushes,
  gitLeaks,
  laptopClone,
  laptopNote,
  laptopWrites,
  LEAKED,
  LEAKED_URI,
  leaksIn,
  NEWER_SECRET,
  purge,
  REASON,
  refreshed,
  rejectForcedPushes,
  SECRET,
  SECRETS,
  settled,
  setup,
  TUNING,
  writeLeakedNote,
} from '../helpers/team-memory-purge.js';

const OTHER_SHARE = 'platform';

const refusalOf = <A, R>(effect: Effect.Effect<A, TeamMemoryPurgeRefused, R>) => Effect.flip(effect);

/** Commits the purged file that an old clone still has on top of the new history. */
const bringBack = (laptop: string) =>
  Effect.gen(function* () {
    const old = yield* gitIn(laptop, 'rev-parse', 'HEAD');
    yield* gitIn(laptop, 'fetch', '--quiet');
    yield* gitIn(laptop, 'reset', '--quiet', '--hard', 'origin/main');
    yield* gitIn(laptop, 'checkout', old, '--', LEAKED);
    yield* gitIn(laptop, 'commit', '--quiet', '-m', 'the file again');
  });

const pushFileAgain = (laptop: string) =>
  Effect.andThen(bringBack(laptop), gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main'));

/** Every Git read of the remote branches of the clone fails. */
const unreadableRemotes = (args: readonly string[]) =>
  Effect.succeed(EffectArray.contains(args, '--remotes') ? gitResult('', 128, 'fatal: no read') : undefined);

describe('a purge of a share whose config names another remote', () => {
  effectIt.live(
    'is refused and changes nothing, also as a retry, and another spelling of the address is accepted',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const {bucket, remote, root, start} = yield* setup();
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        const moved = yield* makeBareShareRemote(root, 'moved', SEED);
        const logged: string[] = [];
        const onboard = writer.onboard.pipe(
          Effect.provideService(
            Logger.CurrentLoggers,
            new Set([Logger.make(({message}) => logged.push(String(message)))]),
          ),
        );
        const warnings = () => EffectArray.filter(logged, EffectString.includes('names another remote'));
        const purgeRecords = Effect.map(fs.readDirectory(bucket, {recursive: true}), entries =>
          EffectArray.filter(entries, EffectString.startsWith(PURGE_PREFIX)),
        );
        const refused = (target: string) =>
          Effect.gen(function* () {
            const head = yield* gitIn(remote, 'rev-parse', 'main');
            const records = yield* purgeRecords;
            const refusal = yield* refusalOf(writer.role.purges.start({reason: REASON, target}));
            expect(refusal.code).toBe('share-not-ready');
            expect(refusal.message).toContain('another remote');
            expect(refusal.message).not.toContain(root);
            expect(yield* gitIn(remote, 'rev-parse', 'main')).toBe(head);
            expect(yield* purgeRecords).toEqual(records);
            expect(writer.role.writer.purgeAccess.lane(SHARE)?.purge).toBeUndefined();
          });
        yield* onboard;
        expect(warnings()).toEqual([]);

        writer.configureRemote(moved);
        yield* onboard;
        yield* onboard;
        expect(warnings()).toHaveLength(1);
        expect(warnings()[0]).not.toContain(root);
        yield* refused(LEAKED_URI);
        expect(yield* writer.read(LEAKED_URI)).toContain('persimmon');

        writer.configureRemote(`file://${remote}/`);
        yield* onboard;
        expect(warnings()).toHaveLength(1);
        const hook = yield* rejectForcedPushes(remote);
        const partial = yield* purge(writer);
        expect(partial).toMatchObject({state: 'partial'});
        yield* fs.remove(hook);

        writer.configureRemote(moved);
        yield* refused(partial?.id ?? '');
        writer.configureRemote(remote);
        expect(yield* purge(writer, partial?.id ?? '')).toMatchObject({state: 'success'});
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'does not start for a returned file until the address is correct',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const {git, remote, root, start} = yield* setup();
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        const laptop = yield* laptopClone(root, remote);
        const old = yield* fs.readFileString(`${laptop}/${LEAKED}`);
        expect(yield* purge(writer)).toMatchObject({state: 'success'});

        writer.configureRemote(`${root}/remote/moved.git`);
        let compared = 0;
        git.state.onRun = args => {
          if (EffectArray.contains(args, 'remote.origin.url')) compared += 1;
          return noAnswer;
        };
        yield* gitIn(laptop, 'fetch', '--quiet', 'origin');
        yield* gitIn(laptop, 'reset', '--quiet', '--hard', 'origin/main');
        yield* laptopWrites(laptop, LEAKED, old);
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
        yield* writer.role.writer.requestRefresh(SHARE);
        yield* eventually(
          'the comparison for the returned file',
          Effect.sync(() => compared > 0),
        );
        const registry = writer.role.writer.purges;
        expect(registry.unfinished(SHARE)).toBeUndefined();
        expect(registry.returned()).toMatchObject([{path: LEAKED, share: SHARE}]);
        expect(yield* writer.read(LEAKED_URI)).not.toContain('persimmon');
        // The refresh that brought the file back can still run; after it, the share takes writes.
        yield* eventually(
          'a write of another memory',
          Effect.map(writer.remember('durable', 'next-note', 'A note meanwhile.'), answer => 'operationId' in answer),
        );
        expect(registry.unfinished(SHARE)).toBeUndefined();

        writer.configureRemote(remote);
        // The writer looks again after a minute; the signal ends that wait.
        yield* Queue.offer(registry.signal, undefined);
        yield* eventually(
          'the purge of the returned file',
          Effect.map(remoteHas(remote, LEAKED), has => !has),
        );
        yield* eventually('the share to settle', settled(writer));
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );
});

describe('team memory purge', () => {
  effectIt.live(
    'a durable purge removes every version from the writer, Git, the feed, the snapshots and the writer volume',
    () =>
      Effect.gen(function* () {
        const {bucket, objectStore, remote, start} = yield* setup();
        const lines: string[] = [];
        const console = yield* Console.Console;
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        const beforeDates = yield* gitIn(remote, 'log', '--format=%an %ae %aI %cI', 'main');
        expect(yield* leaksIn(bucket)).not.toEqual([]);
        expect(yield* gitLeaks(remote, 'reachable')).not.toEqual([]);
        expect(yield* writer.recall('zanzibar passphrase')).toContain('leaked-note');

        const {id} = yield* writer.role.purges.start({reason: REASON, target: LEAKED_URI}).pipe(
          Effect.provideService(Console.Console, {
            ...console,
            log: (...args) => lines.push(EffectArray.join(args, ' ')),
          }),
        );
        yield* eventually('the purge', finished(writer.role, id));
        expect(writer.role.purges.status(id)).toMatchObject({
          share: SHARE,
          state: 'success',
          steps: {clean: 'done', delete: 'done', drain: 'done', objects: 'done', push: 'done'},
        });

        // The writer, the remote, the clone with its unreachable objects, the object store and the whole volume.
        expect(yield* writer.read(LEAKED_URI)).not.toContain('persimmon');
        expect(yield* writer.recall('zanzibar passphrase')).not.toContain('leaked-note');
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
        expect(yield* gitLeaks(writer.worktree, 'all')).toEqual([]);
        expect(yield* leaksIn(bucket)).toEqual([]);
        expect(yield* leaksIn(writer.home)).toEqual([]);

        // The other memories, the commits and their authors and dates stay; the purge adds one commit.
        expect(yield* remoteHas(remote, file('before-note'))).toBe(true);
        expect(yield* remoteHas(remote, file('after-note'))).toBe(true);
        expect(yield* writer.read(`${ROOT}/${file('after-note')}`)).toContain('after the leak');
        expect(yield* writer.read(`${ROOT}/${file('before-note')}`)).toContain('before the leak');
        const afterDates = EffectString.split('\n')(yield* gitIn(remote, 'log', '--format=%an %ae %aI %cI', 'main'));
        expect(EffectArray.join(afterDates.slice(1), '\n')).toBe(beforeDates);
        const tombstones = decodeSharePurgeTombstones(
          yield* gitIn(remote, 'show', `main:${SHARE_PURGE_TOMBSTONE_FILE}`),
        );
        expect(tombstones).toHaveLength(1);
        expect(tombstones?.[0]).toMatchObject({pathHash: sharePurgePathHash(LEAKED)});
        expect(tombstones?.[0]?.versions).toHaveLength(2);

        // One log line, by hash; the stores of the purge hold no text, URI or path.
        const logged = EffectArray.filter(lines, line => EffectString.includes('"event":"purge"')(line));
        expect(logged).toHaveLength(1);
        expect(logged[0]).toContain(REASON);
        expect(logged[0]).toContain('"uriHash"');
        for (const text of [logged[0] ?? '', JSON.stringify(writer.role.purges.status(id))])
          for (const word of [...SECRETS, 'leaked-note']) expect(text).not.toContain(word);
        expect(yield* leaksIn(`${bucket}/purges`, ['leaked-note', REASON, ...SECRETS])).toEqual([]);
        expect(yield* writer.metrics.scrape({recallQueued: 0, recallRunning: 0, sessions: 0})).toContain(
          'threadnote_purges_total{result="success"} 1',
        );

        // Writes work again, and the feed goes on after the cleanup.
        const next = yield* writer.remember('durable', 'next-note', 'A note after the purge.');
        yield* eventually('the next note in Git', remoteHas(remote, file('next-note')));
        yield* eventually(
          'the feed record of the next note',
          Effect.map(objectStore.get(changeFeedKey(Number(next.sequence))), record => record !== undefined),
        );
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  for (const rejected of [false, true])
    effectIt.live(
      `the feed record of a purge is a remote delete with no body while the worktree still has the file${rejected ? ', also when the forced push is rejected' : ''}`,
      () =>
        Effect.gen(function* () {
          // The cleanup waits, so the records are still in the feed at the end.
          const {git, objectStore, remote, start} = yield* setup({purgeReaderGraceMilliseconds: 120_000});
          const writer = yield* start();
          yield* writeLeakedNote(writer);
          if (rejected) yield* rejectForcedPushes(remote);
          const uploaded = eventually(
            'the feed',
            Effect.sync(() => writer.role.feed.uploadedThrough() >= writer.role.writer.journal.lastSequence()),
          );
          yield* uploaded;
          const before = writer.role.writer.journal.lastSequence();
          const go = yield* Deferred.make<void>();
          git.state.onFetch = Deferred.await(go);
          const {id} = yield* writer.role.purges.start({reason: REASON, target: LEAKED});
          yield* eventually(
            'the local delete',
            Effect.sync(() => writer.role.purges.status(id)?.steps.delete === 'done'),
          );
          // The Git step did not run, so HEAD still has the file; a refresh does not load it.
          expect(yield* gitIn(writer.worktree, 'cat-file', '-t', `HEAD:${LEAKED}`)).toBe('blob');
          yield* writer.role.writer.requestRefresh(SHARE);
          yield* uploaded;
          const [first] = EffectArray.filter(yield* feedRecords(objectStore), record => record.sequence > before);
          expect(first).toMatchObject({changes: [{op: 'delete', path: LEAKED}], kind: 'remote'});
          expect(first?.changes).toHaveLength(1);
          expect(yield* writer.read(LEAKED_URI)).not.toContain('persimmon');

          yield* Deferred.succeed(go, undefined);
          yield* eventually(
            'the Git step',
            Effect.sync(() => {
              const push = writer.role.purges.status(id)?.steps.push;
              return push === 'rejected' || push === 'done';
            }),
          );
          // The purge releases the share after the store followed the new HEAD.
          yield* eventually(
            'the share to take writes',
            Effect.sync(() => writer.role.writer.purgeAccess.lane(SHARE)?.purge === undefined),
          );
          yield* uploaded;
          const later = EffectArray.filter(yield* feedRecords(objectStore), record => record.sequence > before);
          for (const record of later) expect(JSON.stringify(record.changes)).not.toContain('body');
          expect(JSON.stringify(later)).not.toContain('persimmon');
          expect(yield* writer.read(LEAKED_URI)).not.toContain('persimmon');
        }).pipe(provideTestLayer(ApplicationLayer)),
      240_000,
    );

  effectIt.live(
    'a memory that is already deleted is purged by its share path, and an unknown one is not found',
    () =>
      Effect.gen(function* () {
        const {bucket, git, remote, root, start} = yield* setup();
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        const laptop = yield* laptopClone(root, remote);
        yield* gitIn(laptop, 'rm', '--quiet', LEAKED);
        yield* gitIn(laptop, 'commit', '--quiet', '-m', 'delete the note');
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
        const beforeDelete = writer.role.writer.journal.lastSequence();
        yield* writer.role.writer.requestRefresh(SHARE);
        // The store loses the note before the journal has the record of the delete.
        yield* eventually(
          'the journal record of the delete',
          Effect.sync(() => writer.role.writer.journal.lastSequence() > beforeDelete),
        );
        expect(yield* writer.read(LEAKED_URI)).not.toContain('persimmon');
        expect(yield* gitLeaks(remote, 'reachable')).not.toEqual([]);

        const head = yield* gitIn(remote, 'rev-parse', 'main');
        const pushes = git.state.pushes.length;
        const sequence = writer.role.writer.journal.lastSequence();
        for (const target of [file('no-such-note'), `${ROOT}/${file('no-such-note')}`, 'not a path', '../x'])
          expect(yield* refusalOf(writer.role.purges.start({reason: REASON, target}))).toMatchObject({
            code: 'not-found',
          });
        expect(yield* refusalOf(writer.role.purges.start({reason: ' ', target: LEAKED}))).toMatchObject({
          code: 'invalid-reason',
        });
        expect(yield* gitIn(remote, 'rev-parse', 'main')).toBe(head);
        expect(git.state.pushes.length).toBe(pushes);
        expect(writer.role.writer.journal.lastSequence()).toBe(sequence);

        expect(yield* purge(writer, `${SHARE}/${LEAKED}`)).toMatchObject({state: 'success'});
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
        expect(yield* leaksIn(bucket)).toEqual([]);
        expect(yield* leaksIn(writer.home)).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a purge removes the open and the resolved conflict records of the memory',
    () =>
      Effect.gen(function* () {
        const {bucket, git, remote, root, start} = yield* setup();
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        const conflicts = writer.role.writer.purgeAccess.conflicts;
        /** The laptop and the writer change the note at the same time, so the rebase records both versions. */
        const collide = (index: number) =>
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const laptop = yield* laptopClone(root, remote, `laptop-${index}`);
            const current = yield* fs.readFileString(`${laptop}/${LEAKED}`);
            // The writer commits first and cannot push, so its fetch always finds both changes.
            git.state.blockPush = true;
            yield* writer.remember('durable', 'leaked-note', `${NEWER_SECRET} Writer ${index}.`);
            yield* laptopWrites(laptop, LEAKED, `${current}\nlaptop ${index}: kumquat\n`);
            yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
            git.state.blockPush = false;
            yield* eventually(
              'the conflict record',
              Effect.map(
                conflicts.recordsFor(SHARE, () => true),
                records => records.length === index,
              ),
            );
          });
        yield* collide(1);
        const [open] = yield* conflicts.recordsFor(SHARE, () => true);
        yield* writer.role.writer.resolveShareConflict(SHARE, open?.id ?? '');
        yield* eventually('the share to settle', settled(writer));
        yield* collide(2);

        expect(yield* purge(writer)).toMatchObject({state: 'success'});
        expect(yield* conflicts.recordsFor(SHARE, () => true)).toEqual([]);
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
        expect(yield* leaksIn(bucket)).toEqual([]);
        expect(yield* leaksIn(writer.home)).toEqual([]);
        expect(git.state.pushes.length).toBeGreaterThan(0);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a handoff purge needs no Git step and gives the share no purge state',
    () =>
      Effect.gen(function* () {
        const {bucket, git, remote, start} = yield* setup();
        const writer = yield* start();
        const kept = yield* writer.remember('handoff', 'kept-handoff', 'The handoff that stays.');
        const receipt = yield* writer.remember('handoff', 'leaked-handoff', SECRET);
        yield* writer.role.snapshots.publish;
        const uri = String(receipt.memoryUri);
        const head = yield* gitIn(remote, 'rev-parse', 'main');
        const pushes = git.state.pushes.length;

        const {id} = yield* writer.role.purges.start({reason: REASON, target: uri});
        expect((yield* writer.role.writer.shareStatuses)[0]).not.toHaveProperty('purge');
        yield* eventually('the purge', finished(writer.role, id));
        expect(writer.role.purges.status(id)).toMatchObject({
          kind: 'handoff',
          state: 'success',
          steps: {clean: 'not-needed', delete: 'done', drain: 'not-needed', objects: 'done', push: 'not-needed'},
        });
        expect(yield* writer.read(uri)).not.toContain('kumquat');
        expect(yield* writer.read(String(kept.memoryUri))).toContain('The handoff that stays.');
        expect(yield* leaksIn(bucket)).toEqual([]);
        expect(yield* leaksIn(writer.home)).toEqual([]);
        expect(yield* gitIn(remote, 'rev-parse', 'main')).toBe(head);
        expect(git.state.pushes.length).toBe(pushes);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a laptop commit that reaches the remote during the rewrite survives, and the purge rewrites again',
    () =>
      Effect.gen(function* () {
        const {git, remote, root, start} = yield* setup();
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        const laptop = yield* laptopClone(root, remote);
        yield* laptopWrites(laptop, file('laptop-note'), laptopNote('The laptop wrote this during the purge.'));
        let raced = false;
        git.state.onPush = args =>
          Effect.gen(function* () {
            if (raced || !EffectArray.some(args, EffectString.startsWith('--force'))) return undefined;
            raced = true;
            yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main').pipe(Effect.orDie);
            return undefined;
          }).pipe(Effect.provideContext(services));
        const services = yield* Effect.context<Effect.Services<ReturnType<typeof gitIn>>>();

        expect(yield* purge(writer)).toMatchObject({state: 'success'});
        const forced = EffectArray.filter(git.state.pushes, push => EffectString.includes('--force')(push));
        expect(forced).toHaveLength(2);
        // Never a bare lease, and never another ref.
        for (const push of forced)
          expect(push).toMatch(
            /^push --porcelain --force-with-lease=refs\/heads\/main:[0-9a-f]{40} origin [0-9a-f]{40}:refs\/heads\/main$/u,
          );
        expect(yield* gitIn(remote, 'show', `main:${file('laptop-note')}`)).toContain('during the purge');
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
        expect(yield* writer.read(`${ROOT}/${file('laptop-note')}`)).toContain('during the purge');
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a branch rule that rejects the forced push gives a partial purge, and the operator can retry the rewrite',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const {bucket, git, remote, start} = yield* setup();
        const first = yield* Scope.make();
        const hook = yield* Effect.gen(function* () {
          const writer = yield* start();
          yield* writeLeakedNote(writer);
          return yield* rejectForcedPushes(remote);
        }).pipe(Scope.provide(first));
        yield* Scope.close(first, Exit.void);
        const second = yield* Scope.make();
        let writer = yield* start().pipe(Scope.provide(second));
        yield* eventually('the share to settle', settled(writer));
        const head = yield* gitIn(remote, 'rev-parse', 'main');

        const partial = yield* purge(writer);
        expect(partial).toMatchObject({state: 'partial', steps: {delete: 'done', objects: 'done', push: 'rejected'}});
        // One fast-forward commit deletes the file and adds the tombstone; its message names no path.
        expect(yield* gitIn(remote, 'rev-list', `${head}..main`)).toMatch(/^[0-9a-f]{40}$/u);
        expect(yield* gitIn(remote, 'diff', '--name-status', head, 'main')).toBe(
          `A\t${SHARE_PURGE_TOMBSTONE_FILE}\nD\t${LEAKED}`,
        );
        expect(yield* gitIn(remote, 'log', '-1', '--format=%B', 'main')).not.toContain('leaked');
        expect(yield* writer.read(LEAKED_URI)).not.toContain('persimmon');
        expect(yield* leaksIn(bucket)).toEqual([]);
        expect((yield* writer.role.writer.shareStatuses)[0]).toMatchObject({
          operatorHint: expect.stringContaining('rejected the forced push'),
          pendingRewrites: 1,
          state: 'degraded',
        });

        // The share works: the next push is a fast-forward, and no purge runs for the old history, also when a new
        // start checks the whole history.
        const before = forcedPushes(git).length;
        yield* writer.remember('durable', 'next-note', 'A note after the partial purge.');
        yield* eventually('the next note in Git', remoteHas(remote, file('next-note')));
        yield* Scope.close(second, Exit.void);
        writer = yield* start();
        yield* refreshed(writer, git);
        expect(writer.role.writer.purgeAccess.lane(SHARE)?.purgeCheckedThrough).toBe(
          yield* gitIn(remote, 'rev-parse', 'main'),
        );
        expect(forcedPushes(git)).toHaveLength(before);
        expect((yield* writer.role.writer.shareStatuses)[0]).toMatchObject({pendingRewrites: 1, state: 'degraded'});
        expect(yield* gitIn(remote, 'rev-list', '--count', `${head}..main`)).toBe('2');
        expect(yield* writer.metrics.scrape({recallQueued: 0, recallRunning: 0, sessions: 0})).not.toContain(
          `threadnote_purge_tombstone_hits_total{share="${SHARE}"}`,
        );

        // After the rule changes, the operator retries by the purge ID.
        yield* fs.remove(hook);
        expect(yield* purge(writer, partial?.id)).toMatchObject({state: 'success', trigger: 'retry'});
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
        expect(yield* gitLeaks(writer.worktree, 'all')).toEqual([]);
        expect(yield* remoteHas(remote, file('next-note'))).toBe(true);
        expect((yield* writer.role.writer.shareStatuses)[0]).toMatchObject({state: 'healthy'});
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'writes to the purged share wait, another share takes writes, and a purged text is refused afterwards',
    () =>
      Effect.gen(function* () {
        const {git, remote, root, start} = yield* setup();
        const platform = yield* makeBareShareRemote(
          root,
          OTHER_SHARE,
          EffectString.replaceAll('release_train', 'platform_train')(SEED),
        );
        const writer = yield* start('writer', [{id: OTHER_SHARE, remote: platform}]);
        yield* writeLeakedNote(writer);
        const reached = yield* Deferred.make<void>();
        const go = yield* Deferred.make<void>();
        git.state.onPush = args =>
          EffectArray.some(args, EffectString.startsWith('--force'))
            ? Effect.as(Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(go)), undefined)
            : noAnswer;
        const {id} = yield* writer.role.purges.start({reason: REASON, target: `memories/shared/${SHARE}/${LEAKED}#L1`});
        yield* Deferred.await(reached);
        const refused = yield* writer.remember('durable', 'waiting-note', 'A note during the purge.');
        expect(refused).toMatchObject({failureCode: 'share-purging', retrySafe: true});
        expect(Number(refused.retryAfterMs)).toBeGreaterThan(0);
        expect(yield* writer.remember('durable', 'other-note', 'A platform note.', OTHER_SHARE)).toHaveProperty(
          'operationId',
        );
        const statuses = yield* writer.role.writer.shareStatuses;
        expect(EffectArray.filter(statuses, status => status.share === SHARE)[0]).toMatchObject({
          purge: {id, state: 'in-progress'},
          state: 'degraded',
        });
        expect(EffectArray.filter(statuses, status => status.share === OTHER_SHARE)[0]).not.toHaveProperty('purge');
        yield* Deferred.succeed(go, undefined);
        yield* eventually('the purge', finished(writer.role, id));
        expect(yield* writer.remember('durable', 'waiting-note', 'A note during the purge.')).toHaveProperty(
          'operationId',
        );

        // The purged text is refused at any path of the share; new text at the purged path is a new memory.
        const sequence = writer.role.writer.journal.lastSequence(SHARE);
        for (const text of [SECRET, NEWER_SECRET])
          expect(yield* writer.remember('durable', 'leaked-note', text)).toMatchObject({
            failureCode: 'content-purged',
            retrySafe: false,
          });
        expect(writer.role.writer.journal.lastSequence(SHARE)).toBe(sequence);
        yield* writer.remember('durable', 'leaked-note', 'A new note on the same topic.');
        yield* eventually('the new memory in Git', remoteHas(remote, LEAKED));
        yield* refreshed(writer, git);
        expect(yield* writer.read(LEAKED_URI)).toContain('A new note on the same topic.');
        const scraped = yield* writer.metrics.scrape({recallQueued: 0, recallRunning: 0, sessions: 0});
        expect(scraped).toMatch(/reason="share-purging".* 1\n/u);
        expect(scraped).toMatch(/reason="content-purged".* 2\n/u);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.effect(
    'a purged file that an old laptop pushes back is never served and is purged again once an hour',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        // The Git runner keeps the live clock of its setup, so the skipped hour does not use up the deadline of a command.
        const {bucket, git, remote, root, start} = yield* TestClock.withLive(setup());
        // The test clock follows the live clock; the test moves the hour itself.
        yield* Effect.forkScoped(
          Effect.forever(Effect.andThen(TestClock.withLive(Effect.sleep('20 millis')), TestClock.adjust('20 millis'))),
        );
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        const laptop = yield* laptopClone(root, remote);
        const old = yield* fs.readFileString(`${laptop}/${LEAKED}`);
        expect(yield* purge(writer)).toMatchObject({state: 'success'});

        const forced = () => forcedPushes(git).length;
        const hits = (count: number) =>
          Effect.map(writer.metrics.scrape({recallQueued: 0, recallRunning: 0, sessions: 0}), text =>
            EffectString.includes(`threadnote_purge_tombstone_hits_total{share="${SHARE}"} ${count}\n`)(text),
          );
        const pushBack = Effect.gen(function* () {
          yield* gitIn(laptop, 'fetch', '--quiet', 'origin');
          yield* gitIn(laptop, 'reset', '--quiet', '--hard', 'origin/main');
          yield* laptopWrites(laptop, LEAKED, old);
          yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
          yield* writer.role.writer.requestRefresh(SHARE);
        });
        const before = forced();

        yield* pushBack;
        yield* eventually('the first hit', hits(1));
        yield* eventually(
          'the first purge of the returned file',
          Effect.map(
            gitIn(remote, 'ls-tree', '-r', '--name-only', 'main'),
            text => !EffectString.includes(LEAKED)(text),
          ),
        );
        yield* eventually('the share to settle', settled(writer));
        expect(forced()).toBe(before + 1);
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
        expect(yield* writer.read(LEAKED_URI)).not.toContain('persimmon');

        // The second return in the same hour: refused and counted, with no forced push.
        yield* pushBack;
        yield* eventually('the second hit', hits(2));
        yield* refreshed(writer, git);
        expect(forced()).toBe(before + 1);
        expect(yield* remoteHas(remote, LEAKED)).toBe(true);
        expect(yield* writer.read(LEAKED_URI)).not.toContain('persimmon');
        expect(yield* leaksIn(bucket)).toEqual([]);

        // Nobody pushes or refreshes any more: the end of the hour alone starts the next purge.
        yield* TestClock.adjust(Duration.hours(1));
        yield* eventually(
          'the second purge of the returned file',
          Effect.map(remoteHas(remote, LEAKED), present => !present),
        );
        yield* eventually('the share to settle again', settled(writer));
        expect(forced()).toBe(before + 2);
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
        expect(yield* leaksIn(writer.home)).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'the admin command starts a purge over HTTP, and a moved memory names its other path',
    () =>
      Effect.gen(function* () {
        const {git, remote, root, start} = yield* setup();
        const writer = yield* start();
        yield* writer.remember('durable', 'leaked-note', SECRET);
        yield* eventually('the note in Git', settled(writer));
        // A laptop moves the memory to another topic; the memory ID stays.
        const laptop = yield* laptopClone(root, remote);
        yield* gitIn(laptop, 'mv', LEAKED, file('moved-note'));
        yield* gitIn(laptop, 'commit', '--quiet', '-m', 'move the note');
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
        yield* writer.role.writer.requestRefresh(SHARE);
        yield* eventually(
          'the moved note',
          Effect.map(writer.read(`${ROOT}/${file('moved-note')}`), EffectString.includes('kumquat')),
        );

        const server = yield* BunHttpServer.make({hostname: TEAM_MEMORY_ADMIN_HOST, port: 0});
        const port = 'port' in server.address ? server.address.port : 0;
        yield* server.serve(
          makeTeamMemoryAdminHandler(
            {...writer.role.writer, purge: writer.role.purges},
            yield* issueTeamMemoryAdminToken(writer.home),
            port,
          ),
        );
        const missing = yield* Effect.flip(
          requestTeamMemoryPurge(writer.home, {reason: REASON, target: file('no-such-note')}, port, port),
        );
        expect(String(missing)).toContain('not-found');
        const memoryId = /^memory_id: (\S+)$/mu.exec(yield* gitIn(remote, 'show', `main:${file('moved-note')}`))?.[1];
        // A lookup that fails is not an unknown memory: the operator must not read that nothing is left.
        const fs = yield* FileSystem.FileSystem;
        const index = `${writer.home}/indexes/lexical`;
        const failed = yield* Effect.acquireUseRelease(
          fs.chmod(index, 0o000),
          () => refusalOf(writer.role.purges.start({reason: REASON, target: `threadnote://memory/${memoryId}`})),
          () => Effect.orDie(fs.chmod(index, 0o755)),
        );
        expect(failed).toMatchObject({code: 'store-unavailable'});
        // By the identity alias, then by the share path of a memory that is no longer live. The history has the same
        // content at both paths, so only the second purge removes the text.
        for (const [target, other, state] of [
          [`threadnote://memory/${memoryId}`, 'leaked-note', 'partial'],
          [file('leaked-note'), undefined, 'success'],
        ] as const) {
          // The first answer also says that the other refs were not searched.
          git.state.onRun = other === undefined ? undefined : unreadableRemotes;
          const answer: unknown = JSON.parse(
            yield* requestTeamMemoryPurge(writer.home, {reason: REASON, target}, port, port),
          );
          git.state.onRun = undefined;
          expect(answer).toMatchObject(
            other === undefined ? {} : {otherPaths: [file(other)], warning: expect.stringContaining('not searched')},
          );
          if (other === undefined) expect(answer).not.toHaveProperty('warning');
          const id = Predicate.isObject(answer) ? String(answer.id) : '';
          yield* eventually(
            'the purge status',
            Effect.map(requestTeamMemoryPurgeStatus(writer.home, id, port, port), text =>
              EffectString.includes(`"state":"${state}"`)(EffectString.replaceAll(': ', ':')(text)),
            ),
          );
        }
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
        expect(yield* gitLeaks(remote, 'reachable', file('moved-note'))).toEqual([]);
        expect(yield* leaksIn(writer.home)).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a rewrite keeps merges, empty commits, authors, dates and every other file, and reports a tag that still holds the memory',
    () =>
      Effect.gen(function* () {
        const {remote, root, start} = yield* setup();
        const laptop = yield* laptopClone(root, remote);
        yield* laptopWrites(laptop, file('caf\u00e9-note'), laptopNote('A note with a non-ASCII name.', 'cafe-note'));
        yield* gitIn(laptop, 'checkout', '--quiet', '-b', 'side');
        yield* laptopWrites(laptop, LEAKED, laptopNote(SECRET, 'leaked-note'));
        yield* gitIn(laptop, 'tag', 'old-state');
        yield* gitIn(laptop, 'checkout', '--quiet', 'main');
        yield* laptopWrites(laptop, file('main-note'), laptopNote('A note of the main line.', 'main-note'));
        yield* gitIn(laptop, 'merge', '--quiet', '--no-ff', '-m', `merge ${LEAKED} (caf\u00e9)`, 'side');
        yield* gitIn(laptop, 'commit', '--quiet', '--allow-empty', '-m', 'an empty commit');
        yield* laptopWrites(laptop, LEAKED, laptopNote(NEWER_SECRET, 'leaked-note'));
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'main', 'old-state');
        const shape = (revision: string) =>
          gitIn(remote, 'log', '--topo-order', '--format=%an|%ae|%aI|%cn|%cI', revision);
        const tag = yield* gitIn(remote, 'rev-parse', 'old-state');
        const unchanged = yield* gitIn(remote, 'rev-parse', `main:${file('caf\u00e9-note')}`);
        const writer = yield* start();
        yield* eventually('the share to settle', settled(writer));
        const before = yield* shape('main');

        const status = yield* purge(writer);
        expect(status).toMatchObject({state: 'partial', steps: {push: 'done'}});
        expect(status?.hint).toContain('tags');
        // The first commit of the new head is the tombstone; every other commit has its place, people and dates.
        expect(yield* shape('main~1')).toBe(before);
        expect(yield* gitIn(remote, 'rev-list', '--count', '--merges', 'main')).toBe('1');
        expect(yield* gitIn(remote, 'log', '--format=%s', '--merges', 'main')).toBe('merge [purged] (caf\u00e9)');
        expect(yield* gitIn(remote, 'rev-parse', `main:${file('caf\u00e9-note')}`)).toBe(unchanged);
        expect(yield* remoteHas(remote, file('main-note'))).toBe(true);
        expect(yield* gitIn(remote, 'log', '--format=%H', 'main', '--', LEAKED)).toBe('');
        // The purge never changes another ref; the clone of the writer keeps nothing of it.
        expect(yield* gitIn(remote, 'rev-parse', 'old-state')).toBe(tag);
        expect(yield* gitLeaks(writer.worktree, 'all')).toEqual([]);

        yield* gitIn(remote, 'tag', '-d', 'old-state');
        expect(yield* purge(writer, status?.id)).toMatchObject({state: 'success'});
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a handoff that only the feed or a snapshot still holds can be purged, and a purge takes the archived copies',
    () =>
      Effect.gen(function* () {
        const {bucket, start} = yield* setup();
        const writer = yield* start();
        const store = yield* ResourceStore;
        const location = {account: 'local', home: writer.home, user: USER};
        const deleted = String((yield* writer.remember('handoff', 'deleted-handoff', SECRET)).memoryUri);
        const moved = String((yield* writer.remember('handoff', 'moved-handoff', NEWER_SECRET)).memoryUri);
        yield* writer.role.snapshots.publish;
        // As the daily cleanup does it: one handoff goes, the other one becomes an archived copy.
        const archived = EffectString.replace('/handoffs/active/', '/handoffs/archived/')(moved);
        expect(archived).not.toBe(moved);
        const copy = EffectString.replace(
          'status: active',
          `status: archived\narchived_from: ${moved}`,
        )(yield* store.read(location, moved));
        const uris = [deleted, moved, archived];
        yield* writer.role.writer.markHandoffsPending(uris);
        yield* store.write(location, archived, copy, {mode: 'upsert'});
        yield* store.remove(location, deleted);
        yield* store.remove(location, moved);
        yield* writer.role.writer.journalHandoffChanges(uris);
        expect(yield* writer.read(archived)).toContain('persimmon');

        expect(yield* purge(writer, deleted)).toMatchObject({state: 'success', steps: {delete: 'done'}});
        expect(yield* leaksIn(bucket, ['kumquat'])).toEqual([]);
        // No snapshot ever has this one, only the feed.
        const fed = String((yield* writer.remember('handoff', 'fed-handoff', 'A pomegranate handoff.')).memoryUri);
        yield* uploadedThrough(writer.role, writer.role.writer.journal.lastSequence());
        yield* writer.role.writer.markHandoffsPending([fed]);
        yield* store.remove(location, fed);
        yield* writer.role.writer.journalHandoffChanges([fed]);
        expect(yield* leaksIn(bucket, ['pomegranate'])).toHaveLength(1);
        expect(yield* purge(writer, fed)).toMatchObject({state: 'success', steps: {delete: 'done'}});
        expect(yield* leaksIn(bucket, ['pomegranate'])).toEqual([]);
        expect(yield* purge(writer, moved)).toMatchObject({state: 'success'});
        expect(yield* writer.read(archived)).not.toContain('persimmon');
        expect(yield* leaksIn(bucket)).toEqual([]);
        expect(yield* leaksIn(writer.home)).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a tombstone file that a laptop writes removes, hides and blocks nothing',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const {git, remote, root, start} = yield* setup();
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        const laptop = yield* laptopClone(root, remote);
        const victim = file('before-note');
        const body = yield* fs.readFileString(`${laptop}/${victim}`);
        const victimCommits = gitIn(remote, 'log', '--format=%s', 'main', '--', victim);
        const version = sharePurgedVersion(`${ROOT}/${victim}`, body);
        const forge = (pendingRewrite: {readonly onto: string} | undefined) =>
          Effect.gen(function* () {
            const entry = {pathHash: sharePurgePathHash(victim), purgedAt: 4_000_000_000_000, versions: [version]};
            yield* laptopWrites(
              laptop,
              SHARE_PURGE_TOMBSTONE_FILE,
              encodeSharePurgeTombstones([pendingRewrite === undefined ? entry : {...entry, pendingRewrite}]),
            );
            yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
            yield* refreshed(writer, git);
          });
        // The victim comes back after the tombstone, as a purged memory would.
        yield* gitIn(laptop, 'rm', '--quiet', victim);
        yield* gitIn(laptop, 'commit', '--quiet', '-m', 'tidy');
        yield* laptopWrites(laptop, victim, body);
        yield* forge(undefined);
        yield* eventually('the share to settle', settled(writer));
        const commits = yield* victimCommits;
        expect(commits).not.toBe('');
        expect(writer.role.purges.status('tp-none')).toBeUndefined();
        expect(forcedPushes(git)).toEqual([]);
        expect(yield* writer.read(`${ROOT}/${victim}`)).toContain('The note before the leak.');
        expect(yield* writer.remember('durable', 'copied-note', 'The note before the leak.')).toHaveProperty(
          'operationId',
        );
        yield* eventually('the copied note in Git', remoteHas(remote, file('copied-note')));
        expect(yield* writer.metrics.scrape({recallQueued: 0, recallRunning: 0, sessions: 0})).toContain(
          `threadnote_purge_tombstone_hits_total{share="${SHARE}"} 1\n`,
        );

        // A pending rewrite in the file adds nothing to the history that an operator purge rewrites.
        yield* gitIn(laptop, 'pull', '--quiet', '--rebase', 'origin', 'main');
        yield* forge({onto: yield* gitIn(remote, 'rev-parse', 'main')});
        expect(yield* purge(writer)).toMatchObject({state: 'success'});
        expect(yield* victimCommits).toBe(commits);
        expect(yield* remoteHas(remote, victim)).toBe(true);
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  for (const kind of ['a directory', 'an oversized file', 'a damaged file'] as const)
    effectIt.live(
      `the tombstone path as ${kind} does not stop a purge or the writes`,
      () =>
        Effect.gen(function* () {
          const {git, remote, root, start} = yield* setup();
          const writer = yield* start();
          yield* writeLeakedNote(writer);
          expect(yield* purge(writer, file('after-note'))).toMatchObject({state: 'success'});
          const laptop = yield* laptopClone(root, remote);
          yield* gitIn(laptop, 'rm', '--quiet', SHARE_PURGE_TOMBSTONE_FILE);
          yield* laptopWrites(
            laptop,
            kind === 'a directory' ? `${SHARE_PURGE_TOMBSTONE_FILE}/x` : SHARE_PURGE_TOMBSTONE_FILE,
            kind === 'an oversized file' ? EffectString.repeat(40 * 1024 * 1024)(' ') : 'x',
          );
          yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
          yield* refreshed(writer, git);
          yield* eventually('the share to settle', settled(writer));

          expect(yield* purge(writer)).toMatchObject({state: 'success'});
          expect(yield* writer.remember('durable', 'next-note', 'A note after the purge.')).toHaveProperty(
            'operationId',
          );
          expect(yield* gitIn(remote, 'rev-list', '--objects', 'main')).not.toContain(LEAKED);
          // The file names the earlier purge again, from its record.
          const tombstones = decodeSharePurgeTombstones(
            yield* gitIn(remote, 'show', `main:${SHARE_PURGE_TOMBSTONE_FILE}`),
          );
          expect(EffectArray.map(tombstones ?? [], entry => entry.pathHash)).toEqual(
            expect.arrayContaining([sharePurgePathHash(LEAKED), sharePurgePathHash(file('after-note'))]),
          );
        }).pipe(provideTestLayer(ApplicationLayer)),
      240_000,
    );

  effectIt.live(
    'a path with glob characters removes only itself, and a parent directory that became a file stops no purge',
    () =>
      Effect.gen(function* () {
        const {git, remote, root, start} = yield* setup();
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        const laptop = yield* laptopClone(root, remote);
        const glob = file('[b]efore-note');
        const below = 'durable/projects/mobile-app/sub/below-note.md';
        yield* laptopWrites(laptop, glob, laptopNote('A note with an odd name.', 'odd-note'));
        yield* laptopWrites(laptop, below, laptopNote('A note in a directory.', 'below-note'));
        yield* gitIn(laptop, '--literal-pathspecs', 'rm', '--quiet', glob, below);
        yield* laptopWrites(laptop, 'durable/projects/mobile-app/sub', 'a file');
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
        yield* refreshed(writer, git);
        yield* rejectForcedPushes(remote);

        expect(yield* purge(writer, glob)).toMatchObject({state: 'partial'});
        expect(yield* remoteHas(remote, file('before-note'))).toBe(true);
        expect(yield* writer.read(`${ROOT}/${file('before-note')}`)).toContain('before the leak');
        expect(yield* purge(writer, below)).toMatchObject({state: 'partial'});
        expect((yield* writer.role.writer.shareStatuses)[0]).toMatchObject({pendingRewrites: 2});
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  for (const kind of ['attributes', 'a submodule'] as const)
    for (const push of ['accepted', 'rejected'] as const)
      effectIt.live(
        `${kind} in the repository cannot stop a purge whose forced push is ${push}`,
        () =>
          Effect.gen(function* () {
            const {git, remote, root, start} = yield* setup();
            const writer = yield* start();
            yield* writeLeakedNote(writer);
            const laptop = yield* laptopClone(root, remote);
            if (kind === 'attributes') {
              const fs = yield* FileSystem.FileSystem;
              yield* fs.writeFileString(`${laptop}/.gitignore`, '*.json\n');
              yield* fs.writeFileString(
                `${laptop}/.gitattributes`,
                `${SHARE_PURGE_TOMBSTONE_FILE} working-tree-encoding=UTF-16\n*.md working-tree-encoding=UTF-32\n`,
              );
              yield* gitIn(laptop, 'add', '.gitignore', '.gitattributes');
              yield* gitIn(laptop, 'commit', '--quiet', '-m', 'attributes');
            } else {
              const head = yield* gitIn(laptop, 'rev-parse', 'HEAD');
              yield* gitIn(laptop, 'update-index', '--cacheinfo', `160000,${head},${LEAKED}`);
              yield* gitIn(laptop, 'commit', '--quiet', '-m', 'a submodule at the path');
              yield* gitIn(laptop, 'revert', '--no-edit', 'HEAD');
            }
            yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
            yield* refreshed(writer, git);
            yield* eventually('the share to settle', settled(writer));
            if (push === 'rejected') yield* rejectForcedPushes(remote);

            expect(yield* purge(writer)).toMatchObject({state: push === 'accepted' ? 'success' : 'partial'});
            expect(yield* remoteHas(remote, LEAKED)).toBe(false);
            expect(
              decodeSharePurgeTombstones(yield* gitIn(remote, 'show', `main:${SHARE_PURGE_TOMBSTONE_FILE}`)),
            ).toMatchObject([{pathHash: sharePurgePathHash(LEAKED)}]);
            expect(yield* writer.remember('durable', 'next-note', 'A note after the purge.')).toHaveProperty(
              'operationId',
            );
            yield* eventually('the next note in Git', remoteHas(remote, file('next-note')));
            // The bytes in Git are the bytes of the memory.
            expect(yield* gitIn(remote, 'show', `main:${file('next-note')}`)).toContain('A note after the purge.');
          }).pipe(provideTestLayer(ApplicationLayer)),
        240_000,
      );

  effectIt.live(
    'a retry still finds a version that only a pull request ever had',
    () =>
      Effect.gen(function* () {
        const {git, remote, root, start} = yield* setup();
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        const laptop = yield* laptopClone(root, remote);
        yield* gitIn(laptop, 'checkout', '--quiet', '-b', 'draft', 'HEAD~4');
        yield* laptopWrites(laptop, LEAKED, laptopNote('A draft with the zanzibar word.', 'leaked-note'));
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:refs/pull/7/head');
        // The first cleanup fails after it removed the refs.
        let cleanups = 0;
        git.state.onRun = args =>
          Effect.sync(() => (args[0] === 'gc' && cleanups++ === 0 ? gitResult('', 128, 'fatal: no space') : undefined));
        const first = yield* purge(writer);
        expect(cleanups).toBe(2);
        expect(first).toMatchObject({state: 'partial'});
        // Nothing changed in the remote.
        const second = yield* purge(writer, first?.id);
        expect(second).toMatchObject({state: 'partial'});
        yield* gitIn(remote, 'update-ref', '-d', 'refs/pull/7/head');
        expect(yield* purge(writer, second?.id)).toMatchObject({state: 'success'});
        expect(yield* gitLeaks(writer.worktree, 'all')).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a pull request that still holds the memory, or a file with the same content, makes the purge partial',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const {git, remote, root, start} = yield* setup();
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        yield* gitIn(remote, 'update-ref', 'refs/pull/1/head', 'main');
        yield* gitIn(remote, 'update-ref', 'refs/pull/2/head', 'main~4');
        const status = yield* purge(writer);
        expect(status).toMatchObject({state: 'partial', steps: {push: 'done'}});
        expect(status?.hint).toContain('pull requests');
        expect(status?.limits).toHaveLength(2);
        // The purge never changes such a ref, and the clone of the writer keeps nothing of it.
        expect(yield* gitIn(remote, 'show', `refs/pull/1/head:${LEAKED}`)).toContain('persimmon');
        expect(yield* gitLeaks(writer.worktree, 'all')).toEqual([]);
        yield* gitIn(remote, 'update-ref', '-d', 'refs/pull/1/head');
        expect(yield* purge(writer, status?.id)).toMatchObject({state: 'success'});

        const laptop = yield* laptopClone(root, remote);
        yield* laptopWrites(laptop, file('twin-note'), yield* fs.readFileString(`${laptop}/${file('after-note')}`));
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
        yield* refreshed(writer, git);
        const copied = yield* purge(writer, file('after-note'));
        expect(copied).toMatchObject({state: 'partial', steps: {push: 'done'}});
        expect(yield* refusalOf(writer.role.purges.start({reason: REASON, target: copied?.id ?? ''}))).toMatchObject({
          code: 'invalid-target',
        });
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a purge keeps the uncommitted files of other memories',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const {remote, root, start} = yield* setup();
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        const other = `${writer.worktree}/${file('before-note')}`;
        const text = `${yield* fs.readFileString(other)}\nan uncommitted line\n`;
        yield* fs.writeFileString(other, text);
        // A laptop changed another memory meanwhile, so its uncommitted version is in the way of the new HEAD.
        const laptop = yield* laptopClone(root, remote);
        const after = yield* fs.readFileString(`${laptop}/${file('after-note')}`);
        yield* laptopWrites(laptop, file('after-note'), `${after}\nThe laptop version.\n`);
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
        yield* fs.writeFileString(`${writer.worktree}/${file('after-note')}`, `${after}\nThe uncommitted version.\n`);
        // A torn write of the purged file is in the way too.
        yield* fs.writeFileString(`${writer.worktree}/${LEAKED}`, 'zanzibar, torn');
        // The first record of the version that is in the way fails, as on a full disk.
        const {conflicts} = writer.role.writer.purgeAccess;
        const {record} = conflicts;
        let failures = 0;
        Object.assign(conflicts, {
          record: (...args: Parameters<typeof record>) =>
            Effect.suspend(() => (failures++ === 0 ? Effect.die('disk-full') : record(...args))),
        });
        expect(yield* purge(writer)).toMatchObject({state: 'success'});
        expect(failures).toBeGreaterThan(1);
        expect(yield* fs.readFileString(other)).toBe(text);
        expect(yield* gitIn(writer.worktree, 'show', `HEAD:${file('after-note')}`)).toContain('The laptop version.');
        expect(yield* writer.role.writer.purgeAccess.conflicts.recordsFor(SHARE, () => true)).toMatchObject([
          {localContent: expect.stringContaining('The uncommitted version.')},
        ]);
        expect(yield* leaksIn(writer.worktree)).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'the old history that a merge of an old clone brings back is purged again, and the share takes writes',
    () =>
      Effect.gen(function* () {
        const {git, remote, root, start} = yield* setup();
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        const laptop = yield* laptopClone(root, remote);
        expect(yield* purge(writer)).toMatchObject({state: 'success'});
        // The rewrite of the old side gives the commits that the clean side has already.
        yield* laptopWrites(laptop, file('laptop-note'), laptopNote('A note from the old clone.'));
        yield* gitIn(laptop, 'pull', '--quiet', '--no-rebase', '--no-edit', 'origin', 'main');
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
        expect(yield* gitLeaks(remote, 'reachable')).not.toEqual([]);
        yield* refreshed(writer, git);
        yield* eventually('the share after the second purge', settled(writer));
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
        expect(yield* gitIn(remote, 'show', `main:${file('laptop-note')}`)).toContain('A note from the old clone.');
        expect(yield* writer.remember('durable', 'next-note', 'A note after the purge.')).toHaveProperty('operationId');
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'two commits that differ only in their signature become one',
    () =>
      Effect.gen(function* () {
        const {git, remote, root, start} = yield* setup();
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        const laptop = yield* laptopClone(root, remote);
        yield* laptopWrites(laptop, file('laptop-note'), laptopNote('A note of a laptop.'));
        const plain = yield* gitIn(laptop, 'rev-parse', 'HEAD');
        const body = yield* gitIn(laptop, 'cat-file', 'commit', plain);
        const signature = 'gpgsig -----BEGIN PGP SIGNATURE-----\n fixture\n -----END PGP SIGNATURE-----';
        yield* (yield* FileSystem.FileSystem).writeFileString(
          `${root}/signed`,
          `${EffectString.replace('\n\n', `\n${signature}\n\n`)(body)}\n`,
        );
        const signed = yield* gitIn(laptop, 'hash-object', '-t', 'commit', '-w', `${root}/signed`);
        expect(signed).not.toBe(plain);
        const both = yield* gitIn(laptop, 'commit-tree', `${plain}^{tree}`, '-p', plain, '-p', signed, '-m', 'both');
        yield* gitIn(laptop, 'push', '--quiet', 'origin', `${both}:refs/heads/main`);
        yield* refreshed(writer, git);
        yield* eventually('the share to settle', settled(writer));
        expect(yield* purge(writer)).toMatchObject({state: 'success'});
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
        expect(yield* gitIn(remote, 'show', `main:${file('laptop-note')}`)).toContain('A note of a laptop.');
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  for (const push of ['accepted', 'rejected'] as const)
    effectIt.live(
      `a damaged .gitmodules file stops no fetch and no purge whose forced push is ${push}`,
      () =>
        Effect.gen(function* () {
          const {git, remote, root, start} = yield* setup();
          const writer = yield* start();
          yield* writeLeakedNote(writer);
          const laptop = yield* laptopClone(root, remote);
          const head = yield* gitIn(laptop, 'rev-parse', 'HEAD');
          const fs = yield* FileSystem.FileSystem;
          yield* fs.writeFileString(`${laptop}/.gitmodules`, '[submodule s]\n');
          yield* gitIn(laptop, 'add', '--force', '.gitmodules');
          yield* gitIn(laptop, 'update-index', '--add', '--cacheinfo', `160000,${head},module`);
          yield* gitIn(laptop, 'update-index', '--cacheinfo', `160000,${head},${LEAKED}`);
          yield* gitIn(laptop, 'commit', '--quiet', '-m', 'modules');
          yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
          yield* refreshed(writer, git);
          yield* eventually(
            'the damaged file in the clone',
            fs.exists(`${writer.worktree}/.gitmodules`).pipe(Effect.orDie),
          );
          // Git has no memory at that path now, so the server must not serve the old one.
          yield* eventually(
            'the store without the memory that became a submodule',
            Effect.map(writer.read(LEAKED_URI), text => !EffectString.includes('persimmon')(text)),
          );
          // The refresh still reads what comes after it, also the correction.
          yield* gitIn(laptop, 'rm', '--quiet', '--cached', 'module');
          yield* gitIn(laptop, 'commit', '--quiet', '-m', 'one module less');
          yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
          yield* eventually(
            'the next commit in the clone',
            Effect.gen(function* () {
              yield* refreshed(writer, git);
              return (
                (yield* gitIn(writer.worktree, 'rev-parse', 'HEAD')) === (yield* gitIn(remote, 'rev-parse', 'main'))
              );
            }),
          );
          if (push === 'rejected') yield* rejectForcedPushes(remote);
          expect(yield* purge(writer)).toMatchObject({state: push === 'accepted' ? 'success' : 'partial'});
          expect(yield* remoteHas(remote, LEAKED)).toBe(false);
          if (push === 'accepted') expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
          expect(yield* writer.remember('durable', 'next-note', 'A note after the purge.')).toHaveProperty(
            'operationId',
          );
          yield* eventually('the next note in Git', remoteHas(remote, file('next-note')));
        }).pipe(provideTestLayer(ApplicationLayer)),
      240_000,
    );

  for (const step of ['read', 'rewritten'] as const)
    effectIt.live(
      `a history that cannot be ${step} gives a partial purge with its cause, and a retry removes the rest`,
      () =>
        Effect.gen(function* () {
          const {git, remote, root, start} = yield* setup();
          const writer = yield* start();
          yield* writeLeakedNote(writer);
          const laptop = yield* laptopClone(root, remote);
          const cannotRewrite = (args: readonly string[]) =>
            Effect.succeed(
              (
                step === 'read'
                  ? // The start of a purge reads from HEAD; the steps after it read from the commit of the branch.
                    EffectArray.contains(args, '--raw') && !EffectArray.contains(args, 'HEAD')
                  : args[0] === 'update-ref' && args[1] === 'refs/threadnote/purge/source'
              )
                ? gitResult('', 128, 'fatal: no rewrite')
                : undefined,
            );
          git.state.onRun = cannotRewrite;
          const partial = yield* purge(writer);
          expect(partial).toMatchObject({
            hint: expect.stringContaining(`purge ${partial?.id ?? ''} --reason`),
            lastFailure: step === 'read' ? 'git-history-unreadable' : 'git-rewrite-failed',
            state: 'partial',
            steps: {objects: 'done', push: 'failed'},
          });
          expect(forcedPushes(git)).toEqual([]);
          expect(yield* remoteHas(remote, LEAKED)).toBe(false);
          expect((yield* writer.role.writer.shareStatuses)[0]).toMatchObject({
            operatorHint: expect.stringContaining('lastFailure'),
            pendingRewrites: 1,
          });
          expect(yield* writer.remember('durable', 'next-note', 'A note after the purge.')).toHaveProperty(
            'operationId',
          );
          yield* eventually('the next note in Git', remoteHas(remote, file('next-note')));

          if (step === 'read') {
            // Nobody can tell what the other refs hold when they cannot be read.
            git.state.onRun = args =>
              Effect.succeed(
                EffectArray.contains(args, '--objects') ? gitResult('', 128, 'fatal: no read') : undefined,
              );
            expect(yield* purge(writer, partial?.id)).toMatchObject({
              hint: expect.stringContaining('Other refs'),
              state: 'partial',
              steps: {push: 'done'},
            });
            expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
            return;
          }
          git.state.onRun = undefined;
          expect(yield* purge(writer, partial?.id)).toMatchObject({state: 'success', trigger: 'retry'});
          expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);

          // A version that comes back is purged one time, and the old history starts no other purge.
          git.state.onRun = cannotRewrite;
          yield* pushFileAgain(laptop);
          yield* refreshed(writer, git);
          const {purges} = writer.role.writer;
          const again = () => EffectArray.filter(purges.all(), record => record.trigger === 'tombstone');
          yield* eventually(
            'the end of the second purge',
            Effect.sync(() => again()[0]?.outcome !== undefined),
          );
          expect(again()).toMatchObject([{outcome: 'partial', rewriteFailure: 'git-rewrite-failed'}]);
          expect(yield* remoteHas(remote, LEAKED)).toBe(false);
          yield* refreshed(writer, git);
          expect(purges.returned()).toEqual([]);
          expect(again()).toHaveLength(1);
          expect(yield* writer.remember('durable', 'last-note', 'A last note.')).toHaveProperty('operationId');
        }).pipe(provideTestLayer(ApplicationLayer)),
      240_000,
    );

  effectIt.live(
    'a memory that only another branch holds is not unknown when that branch cannot be read',
    () =>
      Effect.gen(function* () {
        const {git, remote, root, start} = yield* setup();
        const laptop = yield* laptopClone(root, remote);
        yield* laptopWrites(laptop, LEAKED, laptopNote(SECRET, 'leaked-note'));
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:draft');
        const writer = yield* start();
        git.state.onRun = unreadableRemotes;
        expect(yield* refusalOf(writer.role.purges.start({reason: REASON, target: LEAKED_URI}))).toMatchObject({
          code: 'store-unavailable',
        });
        git.state.onRun = undefined;
        expect(
          yield* refusalOf(writer.role.purges.start({reason: REASON, target: file('no-such-note')})),
        ).toMatchObject({code: 'not-found'});
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a version over the size limit keeps the warning of the share until a purge by path removes it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const {git, remote, root, start} = yield* setup();
        let large = 'none';
        // Git reports a size over the limit for this blob.
        Object.assign(git.runner, {
          runBytes: (...call: Parameters<typeof git.real.runBytes>) =>
            Effect.map(git.real.runBytes(...call), result =>
              call[1][1] === '--batch-check'
                ? {
                    ...result,
                    stdout: new TextEncoder().encode(
                      EffectString.replace(
                        new RegExp(`^${large} blob \\d+$`, 'mu'),
                        `${large} blob 999999999`,
                      )(new TextDecoder().decode(result.stdout)),
                    ),
                  }
                : result,
            ),
        });
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        const laptop = yield* laptopClone(root, remote);
        const old = yield* laptopClone(root, remote, 'old-laptop');
        large = yield* gitIn(remote, 'rev-parse', `main:${LEAKED}`);
        const hook = yield* rejectForcedPushes(remote);
        const tooLarge = {hint: expect.stringContaining('128 MiB'), state: 'partial'};
        const waiting = {operatorHint: expect.stringContaining('by path'), pendingRewrites: 1, state: 'degraded'};
        const partial = yield* purge(writer);
        expect(partial).toMatchObject(tooLarge);
        expect((yield* writer.role.writer.shareStatuses)[0]).toMatchObject(waiting);
        yield* fs.remove(hook);

        // A purge of another memory rewrites the branch, but it cannot know this version.
        expect(yield* purge(writer, file('before-note'))).toMatchObject({state: 'success'});
        expect(yield* gitLeaks(remote, 'reachable')).not.toEqual([]);
        expect((yield* writer.role.writer.shareStatuses)[0]).toMatchObject(waiting);

        const retried = yield* purge(writer, partial?.id);
        expect(retried).toMatchObject(tooLarge);
        expect(retried?.hint).toContain('new purge by path');
        expect((yield* writer.role.writer.shareStatuses)[0]).toMatchObject(waiting);

        // An old clone brings the smaller version back. The server purges that one again, but not the large one.
        const first = yield* gitIn(laptop, 'log', '--format=%H', '--diff-filter=A', '--', LEAKED);
        yield* gitIn(laptop, 'fetch', '--quiet', 'origin');
        yield* gitIn(laptop, 'reset', '--quiet', '--hard', 'origin/main');
        yield* gitIn(laptop, 'checkout', '--quiet', first, '--', LEAKED);
        yield* gitIn(laptop, 'commit', '--quiet', '-m', 'Bring the smaller version back');
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
        yield* refreshed(writer, git);
        yield* eventually(
          'the purge of the returned version',
          Effect.map(remoteHas(remote, LEAKED), present => !present),
        );
        yield* eventually(
          'the end of that purge',
          Effect.map(writer.role.writer.shareStatuses, statuses => statuses[0]?.purge === undefined),
        );
        expect(yield* gitIn(remote, 'rev-list', '--objects', 'main')).toContain(large);
        expect((yield* writer.role.writer.shareStatuses)[0]).toMatchObject(waiting);

        const byPath = Effect.gen(function* () {
          expect(yield* purge(writer, `${SHARE}/${LEAKED}`)).toMatchObject({state: 'success'});
          expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
          expect((yield* writer.role.writer.shareStatuses)[0]).toMatchObject({state: 'healthy'});
        });
        yield* byPath;

        // An old clone merges its old history back. A retry by ID pushes, but the large version stays in the history.
        yield* gitIn(old, 'fetch', '--quiet', 'origin');
        yield* gitIn(old, 'merge', '--quiet', '--no-commit', 'origin/main');
        yield* gitIn(old, 'rm', '--quiet', '--force', LEAKED, file('before-note'));
        yield* gitIn(old, 'commit', '--quiet', '-m', 'Merge');
        yield* gitIn(old, 'push', '--quiet', 'origin', 'HEAD:main');
        expect(yield* purge(writer, partial?.id)).toMatchObject(tooLarge);
        // The merge brought the other purged memory back too, so the server purges it again.
        yield* eventually(
          'the purge of the other returned memory',
          Effect.map(
            gitIn(remote, 'log', '--full-history', '-m', '--format=%H', 'main', '--', file('before-note')),
            commits => commits === '',
          ),
        );
        yield* eventually(
          'the end of that purge',
          Effect.map(writer.role.writer.shareStatuses, statuses => statuses[0]?.purge === undefined),
        );
        expect(yield* gitIn(remote, 'rev-list', '--objects', 'main')).toContain(large);
        expect((yield* writer.role.writer.shareStatuses)[0]).toMatchObject(waiting);
        yield* byPath;
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a memory file over the output limit of a command does not hold the share, and a purge removes it',
    () =>
      Effect.gen(function* () {
        const {git, remote, root, start} = yield* setup();
        const limit = 4000;
        const exceeded = CommandOutputLimitExceeded.make({
          args: [],
          executable: 'git',
          maxOutputBytes: limit,
          message: 'too long',
        });
        // The default output limit of a command, smaller here, for the commands that print a memory. `run` gives exit code
        // 124 over the limit, and `runBytes` fails.
        Object.assign(git.runner, {
          run: (...call: Parameters<typeof git.real.run>) =>
            Effect.map(git.real.run(...call), result =>
              call[1][0] === 'show' && result.stdout.length > limit ? gitResult('', 124, 'too long') : result,
            ),
          runBytes: (...call: Parameters<typeof git.real.runBytes>) =>
            Effect.filterOrFail(
              git.real.runBytes(...call),
              result => result.stdout.length <= (call[3]?.maxOutputBytes ?? limit),
              () => exceeded,
            ),
        });
        const writer = yield* start();
        yield* eventually('the start of the share', settled(writer));
        const laptop = yield* laptopClone(root, remote);
        yield* laptopWrites(
          laptop,
          LEAKED,
          laptopNote(`${SECRET}\n${EffectString.repeat(limit)('long ')}`, 'leaked-note'),
        );
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
        yield* writer.remember('durable', 'next-note', 'A note beside the large one.');
        yield* eventually('the next note in Git', remoteHas(remote, file('next-note')));
        yield* eventually('the share to settle', settled(writer));
        expect(yield* purge(writer)).toMatchObject({state: 'success'});
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a pull request that cannot be read stops no rewrite of the share branch',
    () =>
      Effect.gen(function* () {
        const {git, remote, root, start} = yield* setup();
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        const laptop = yield* laptopClone(root, remote);
        yield* laptopWrites(laptop, LEAKED, laptopNote('A draft with the zanzibar word.', 'leaked-note'));
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:refs/pull/7/head');
        git.state.onRun = args =>
          Effect.succeed(
            EffectArray.contains(args, '--glob=refs/threadnote/purge/*')
              ? gitResult('', 128, 'fatal: no read')
              : undefined,
          );
        const partial = yield* purge(writer);
        expect(partial).toMatchObject({
          hint: expect.stringContaining('pull requests'),
          state: 'partial',
          steps: {push: 'done'},
        });
        expect(partial).not.toHaveProperty('lastFailure');
        expect(yield* gitIn(remote, 'log', '--oneline', 'main', '--', LEAKED)).toBe('');
        expect((yield* writer.role.writer.shareStatuses)[0]).toMatchObject({state: 'healthy'});
        // A retry that cannot read the other refs either is no success. The fault ends with the pull request.
        const again = yield* purge(writer, partial?.id);
        expect(again).toMatchObject({state: 'partial'});
        yield* gitIn(remote, 'update-ref', '-d', 'refs/pull/7/head');
        git.state.onRun = undefined;
        expect(yield* purge(writer, again?.id)).toMatchObject({state: 'success'});
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a pull request that goes after its fetch failed makes that purge partial, and no later one',
    () =>
      Effect.gen(function* () {
        const {git, remote, root, start} = yield* setup();
        const writer = yield* start();
        const draft = 'A draft with the zanzibar word.';
        // Both refs start before the memory, so only the draft text can tell that the branch holds a copy.
        const laptop = yield* laptopClone(root, remote);
        yield* laptopWrites(laptop, LEAKED, laptopNote(draft, 'leaked-note'));
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:refs/pull/7/head');
        yield* gitIn(laptop, 'reset', '--quiet', '--hard', 'origin/main');
        yield* laptopWrites(laptop, file('copied-note'), laptopNote(draft, 'copied-note'));
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:refs/heads/copy');
        yield* writeLeakedNote(writer);
        const services = yield* Effect.context<Effect.Services<ReturnType<typeof gitIn>>>();
        git.state.onRun = args =>
          args[0] === 'fetch' && EffectString.startsWith('+refs/pull/')(args.at(-1) ?? '')
            ? gitIn(remote, 'update-ref', '-d', 'refs/pull/7/head').pipe(
                Effect.as(gitResult('', 128, 'fatal: not our ref')),
                Effect.provideContext(services),
                Effect.orDie,
              )
            : noAnswer;
        expect(yield* purge(writer)).toMatchObject({state: 'partial'});
        expect(yield* gitIn(remote, 'show', `copy:${file('copied-note')}`)).toContain(draft);
        expect(yield* purge(writer, `${ROOT}/${file('before-note')}`)).toMatchObject({state: 'success'});
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'an existing clone with large files turns the attribute rules off, and a failure of that leaves the share usable',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const {git, remote, root, start} = yield* setup();
        const laptop = yield* laptopClone(root, remote);
        // Together more than the default output limit of a command, 5 MiB.
        for (const topic of ['first-note', 'second-note', 'third-note'])
          yield* laptopWrites(laptop, file(topic), laptopNote(EffectString.repeat(200_000)('a long line\n'), topic));
        yield* laptopWrites(laptop, '.gitattributes', '* text=auto\n');
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
        const once = Effect.fnUntraced(function* (attributes: boolean) {
          const writer = yield* start();
          yield* eventually('the share to settle', settled(writer));
          expect((yield* writer.role.writer.shareStatuses)[0]).toMatchObject({state: 'healthy'});
          const found = yield* gitIn(
            writer.worktree,
            'rev-parse',
            '--path-format=absolute',
            '--git-path',
            'info/attributes',
          );
          expect(yield* fs.exists(found)).toBe(attributes);
          expect(yield* gitIn(writer.worktree, 'status', '--porcelain')).toBe('');
          return {file: found, writer};
        }, Effect.scoped);
        // As a server without this step made it.
        yield* fs.remove((yield* once(true)).file);
        git.state.onRun = args =>
          Effect.succeed(
            args[0] === 'cat-file' && args[1] === '--batch' ? gitResult('', 128, 'fatal: no read') : undefined,
          );
        yield* once(false);
        git.state.onRun = undefined;
        yield* once(true);
        const writer = yield* start();
        expect(yield* writer.remember('durable', 'next-note', 'A note.')).toHaveProperty('operationId');
        yield* eventually('the next note in Git', remoteHas(remote, file('next-note')));
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'an old clone that forces the old history back, during or after a purge, is purged again',
    () =>
      Effect.gen(function* () {
        const {git, remote, root, start} = yield* setup();
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        const laptop = yield* laptopClone(root, remote);
        const services = yield* Effect.context<Effect.Services<ReturnType<typeof gitIn>>>();
        const forceBack = gitIn(laptop, 'push', '--quiet', '--force', 'origin', 'HEAD:main').pipe(
          Effect.provideContext(services),
        );
        let pushed = false;
        git.state.onPush = (args, worktree) =>
          Effect.gen(function* () {
            if (pushed || !EffectArray.some(args, EffectString.startsWith('--force'))) return undefined;
            pushed = true;
            const result = yield* git.real.run(worktree, args, undefined);
            yield* forceBack;
            return result;
          }).pipe(Effect.orDie);
        expect(yield* purge(writer)).toMatchObject({
          hint: expect.stringContaining('pushed the old history'),
          state: 'partial',
        });
        const clean = Effect.map(gitLeaks(remote, 'reachable'), leaks => leaks.length === 0);
        yield* refreshed(writer, git);
        yield* eventually('the purge of the old history', clean);
        yield* eventually('the share to settle', settled(writer));
        expect(yield* writer.remember('durable', 'next-note', 'A note after the purge.')).toHaveProperty('operationId');
        yield* eventually('the next note in Git', remoteHas(remote, file('next-note')));

        // After the purge. The server purges one path again after an hour, and the operator can do it at once.
        yield* forceBack;
        expect(yield* gitLeaks(remote, 'reachable')).not.toEqual([]);
        yield* refreshed(writer, git);
        expect(yield* writer.read(LEAKED_URI)).not.toContain('persimmon');
        expect(yield* purge(writer)).toMatchObject({state: 'success'});
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
        // The write that the forced push removed from the remote is there again.
        expect(yield* remoteHas(remote, file('next-note'))).toBe(true);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a purged memory that a clone pushes back during the purge of another memory is purged again',
    () =>
      Effect.gen(function* () {
        const {git, remote, root, start} = yield* setup();
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        const laptop = yield* laptopClone(root, remote);
        expect(yield* purge(writer)).toMatchObject({state: 'success'});
        const services = yield* Effect.context<Effect.Services<ReturnType<typeof gitIn>>>();
        // The other purge rewrites a remote head that has the file already, so no later refresh brings it.
        let pushed = false;
        git.state.onFetch = Effect.suspend(() => {
          if (pushed || writer.role.writer.purges.openGit(SHARE) === undefined) return Effect.void;
          return pushFileAgain(laptop).pipe(
            Effect.andThen(Effect.sync(() => (pushed = true))),
            Effect.asVoid,
            Effect.provideContext(services),
            Effect.orDie,
          );
        });
        expect(yield* purge(writer, `${ROOT}/${file('before-note')}`)).toMatchObject({state: 'success'});
        expect(pushed).toBe(true);
        yield* eventually(
          'the purge of the returned file',
          Effect.map(remoteHas(remote, LEAKED), present => !present),
        );
        yield* eventually('the share to settle', settled(writer));
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
        expect(yield* writer.read(LEAKED_URI)).not.toContain('persimmon');
        expect(yield* remoteHas(remote, file('after-note'))).toBe(true);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a purged memory that comes back while the purge of another memory cannot drain is purged again',
    () =>
      Effect.gen(function* () {
        const {git, remote, root, start} = yield* setup({...TUNING, purgeDrainTimeoutMilliseconds: 10_000});
        const writer = yield* start();
        const {purges} = writer.role.writer;
        yield* writeLeakedNote(writer);
        const laptop = yield* laptopClone(root, remote);
        expect(yield* purge(writer)).toMatchObject({state: 'success'});
        // The backlog waits. The clone pushes the file before the first push of the drain, and each later push fails.
        const services = yield* Effect.context<Effect.Services<ReturnType<typeof gitIn>>>();
        let pushed = false;
        git.state.onPush = () => {
          if (pushed || purges.openGit(SHARE) === undefined)
            return Effect.succeed(gitResult('', 1, 'fatal: unable to access remote: Could not resolve host'));
          return pushFileAgain(laptop).pipe(
            Effect.andThen(Effect.sync(() => (pushed = true))),
            Effect.as(undefined),
            Effect.provideContext(services),
            Effect.orDie,
          );
        };
        yield* writer.remember('durable', 'waiting-note', 'A note that waits for its push.');
        expect(yield* purge(writer, `${ROOT}/${file('before-note')}`)).toMatchObject({state: 'failed'});
        expect(pushed).toBe(true);
        git.state.onPush = undefined;
        yield* eventually(
          'the start of a purge of the returned file',
          Effect.sync(() => EffectArray.some(purges.all(), record => record.trigger === 'tombstone')),
        );
        expect(yield* writer.read(LEAKED_URI)).not.toContain('persimmon');
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a branch with the name HEAD is checked like any other ref',
    () =>
      Effect.gen(function* () {
        const {remote, start} = yield* setup();
        const writer = yield* start();
        yield* writeLeakedNote(writer);
        yield* gitIn(remote, 'update-ref', 'refs/heads/HEAD', 'main');
        const partial = yield* purge(writer);
        expect(partial).toMatchObject({hint: expect.stringContaining('Other refs'), state: 'partial'});
        expect(yield* remoteHas(remote, LEAKED)).toBe(false);
        yield* gitIn(remote, 'update-ref', '-d', 'refs/heads/HEAD');
        expect(yield* purge(writer, partial?.id)).toMatchObject({state: 'success'});
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a new clone never serves a returned version that a line ending rule would change',
    () =>
      Effect.gen(function* () {
        const {git, remote, root, start} = yield* setup();
        const scope = yield* Scope.make();
        const laptop = yield* Effect.gen(function* () {
          const writer = yield* start();
          yield* writeLeakedNote(writer);
          const clone = yield* laptopClone(root, remote);
          expect(yield* purge(writer)).toMatchObject({state: 'success'});
          return clone;
        }).pipe(Scope.provide(scope));
        yield* Scope.close(scope, Exit.void);
        yield* bringBack(laptop);
        yield* laptopWrites(laptop, '.gitattributes', '*.md text eol=crlf\n');
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
        const writer = yield* start('second-writer');
        expect(yield* writer.read(LEAKED_URI)).not.toContain('persimmon');
        yield* refreshed(writer, git);
        yield* eventually('the share to settle', settled(writer));
        expect(yield* writer.read(LEAKED_URI)).not.toContain('persimmon');
        expect(yield* remoteHas(remote, LEAKED)).toBe(false);
        expect(yield* writer.read(`${ROOT}/${file('after-note')}`)).not.toContain('\r');
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );
});
