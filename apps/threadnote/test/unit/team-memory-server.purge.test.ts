import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Deferred, Duration, Effect, Schema, String as EffectString} from 'effect';
import {describe, expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {CHANGE_FEED_PREFIX} from '@threadnote/threadnote/team_memory_server/change_feed';
import type {TeamMemoryObjectStore} from '@threadnote/threadnote/team_memory_server/object_store';
import {makeTeamMemoryMetrics} from '@threadnote/threadnote/team_memory_server/metrics';
import {PURGE_PREFIX} from '@threadnote/threadnote/team_memory_server/purge';
import {classifyPurgePush, filterFastExport} from '@threadnote/threadnote/team_memory_server/purge_git';
import {startTeamMemoryWriterRole} from '@threadnote/threadnote/team_memory_server/recovery';
import {SNAPSHOT_PREFIX} from '@threadnote/threadnote/team_memory_server/snapshots';
import {TeamMemoryPurgeRecordSchema} from '@threadnote/threadnote/team_memory_server/write_journal';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {gitResult} from '../helpers/team-memory-server.js';
import {eventually, noAnswer, remoteHas, SHARE, USER} from '../helpers/team-memory-writer.js';
import {
  file,
  finished,
  gitLeaks,
  LEAKED,
  LEAKED_URI,
  leaksIn,
  purge,
  REASON,
  settled,
  setup,
  TUNING,
  writeLeakedNote,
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
          waitingFor: 'git-remote',
        });
        expect((yield* writer.role.writer.shareStatuses)[0]).toMatchObject({
          purge: {id, state: 'waiting', waitingFor: 'git-remote'},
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

  for (const seam of ['drain', 'delete', 'before-push', 'after-push', 'snapshot', 'cleanup'] as const)
    for (const volume of ['writer', 'new-volume'] as const)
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
                  (seam === 'delete' &&
                    EffectString.startsWith(PURGE_PREFIX)(key) &&
                    writer.role.purges.status(EffectString.slice(PURGE_PREFIX.length, -'.json'.length)(key))?.steps
                      .delete === 'done') ||
                  (seam === 'snapshot' && EffectString.startsWith(SNAPSHOT_PREFIX)(key))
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
          }).pipe(provideTestLayer(ApplicationLayer)),
        240_000,
      );
});

describe('purge push classes', () => {
  const push = (line: string, stderr = '') =>
    classifyPurgePush({exitCode: 1, stderr, stdout: `To /remote\n!\tabc:refs/heads/main\t${line}\nDone\n`});

  effectIt('a moved head, a branch rule and an unreachable remote are three classes', () => {
    expect(push('[rejected] (stale info)')).toBe('lease');
    expect(push('[rejected] (fetch first)')).toBe('lease');
    expect(push('[remote rejected] (pre-receive hook declined)')).toBe('rule');
    expect(push('[remote rejected] (protected branch hook declined)')).toBe('rule');
    expect(push('[remote rejected] (non-fast-forward)')).toBe('rule');
    expect(push('[remote rejected] (cannot lock ref)')).toBe('lease');
    expect(push('[remote rejected] (internal server error)')).toBe('unavailable');
    // Text of a remote hook never decides.
    expect(classifyPurgePush({exitCode: 128, stderr: 'fatal: protected branch', stdout: ''})).toBe('unavailable');
    expect(classifyPurgePush({exitCode: 0, stderr: '', stdout: ''})).toBe('ok');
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
