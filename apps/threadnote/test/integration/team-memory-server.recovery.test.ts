import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Duration, Effect, FileSystem, Option, Path, String as EffectString} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {ResourceStore} from '@threadnote/store/resource-store';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {
  CHANGE_FEED_PREFIX,
  changeFeedKey,
  decodeChangeFeedRecord,
} from '@threadnote/threadnote/team_memory_server/change_feed';
import {runTeamMemoryHandoffCleanup} from '@threadnote/threadnote/team_memory_server/handoff_cleanup';
import {
  makeLocalDirectoryObjectStore,
  type TeamMemoryObjectStore,
} from '@threadnote/threadnote/team_memory_server/object_store';
import {TEAM_MEMORY_RECOVERY_PATH} from '@threadnote/threadnote/team_memory_server/recovery';
import {
  encodeSnapshotArchive,
  SNAPSHOT_PREFIX,
  snapshotKey,
  snapshotPartKey,
} from '@threadnote/threadnote/team_memory_server/snapshots';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {TEAM_MEMORY_PUBLISH_NOTIFICATION_PATH} from '@threadnote/threadnote/team_memory_server/webhook';
import {runCommand} from '@threadnote/threadnote/utils';
import {SHARE_PURGE_TOMBSTONE_FILE} from '@threadnote/threadnote/share/purge_tombstone';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {
  file,
  finished,
  forcedPushes,
  gitLeaks,
  laptopClone,
  laptopWrites,
  LEAKED,
  LEAKED_URI,
  leaksIn,
  purge,
  REASON,
  SECRET,
  settled,
  setup,
  writeLeakedNote,
} from '../helpers/team-memory-purge.js';
import {
  gitIdentity,
  gitIn,
  gitResult,
  makeBareShareRemote,
  makeScriptedShareGit,
  makeTeamMemoryFixture,
  makeWriterRoleHome,
  settleFibers,
  startScriptedWriterRole,
  untilTrue,
} from '../helpers/team-memory-server.js';
import {
  eventually,
  feedRecords,
  makeControlledGit,
  PROJECT,
  remoteHas,
  ROOT,
  SEED,
  SHARE,
  startWriter,
  structured,
  uploadedThrough,
  USER,
} from '../helpers/team-memory-writer.js';

describe('team memory volume recovery', () => {
  effectIt.live(
    'a new empty volume restores the snapshot, replays the feed, pushes the durable writes that Git lacks, and restores the handoffs',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-recovery-'});
        const remote = yield* makeBareShareRemote(root, SHARE, SEED);
        const objectStore = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
        const durablePath = (topic: string) => `durable/projects/${PROJECT}/${topic}.md`;

        // The first volume: a pushed write and a handoff before the snapshot; after it, a write that never reaches
        // Git and a second handoff, both in the feed; then a write that is acknowledged but never uploaded.
        const handoffs = yield* Effect.scoped(
          Effect.gen(function* () {
            const git = yield* makeControlledGit;
            const uploads = {blocked: false};
            const firstStore: TeamMemoryObjectStore = {
              ...objectStore,
              put: (key, body) =>
                Effect.suspend(() =>
                  uploads.blocked ? Effect.die(new Error('The object store is down.')) : objectStore.put(key, body),
                ),
            };
            const first = yield* startWriter(root, 'volume-1', remote, firstStore, git.runner);
            yield* first.remember('durable', 'pushed-note', 'The pushed note reached Git before the snapshot.');
            yield* eventually('the pushed note in Git', remoteHas(remote, durablePath('pushed-note')));
            const before = yield* first.remember('handoff', 'recovery-before', 'Handoff written before the snapshot.');
            const snapshot = yield* first.role.snapshots.publish;
            expect(snapshot.manifest.sequence).toBe(3);

            git.state.blockPush = true;
            const missing = yield* first.remember(
              'durable',
              'missing-note',
              'This note waited for its push when the volume was lost.',
            );
            const after = yield* first.remember('handoff', 'recovery-after', 'Handoff written after the snapshot.');
            yield* uploadedThrough(first.role, Number(after.sequence));
            expect(Number(missing.sequence)).toBe(4);
            uploads.blocked = true;
            const lost = yield* first.remember(
              'durable',
              'lost-note',
              'This note was acknowledged but never uploaded.',
            );
            // The volume is lost before the feed could upload the last batch.
            expect(first.role.feed.uploadedThrough()).toBeLessThan(Number(lost.sequence));
            return {
              after: String(after.memoryUri),
              before: String(before.memoryUri),
              lost: Number(lost.sequence),
              lostOperation: lost.operationId,
              missingOperation: missing.operationId,
            };
          }),
        );
        expect(yield* remoteHas(remote, durablePath('missing-note'))).toBe(false);

        // A new empty volume with the same object store and remote.
        const second = yield* startWriter(root, 'volume-2', remote, objectStore, (yield* makeControlledGit).runner);
        yield* eventually('the missing note in Git', remoteHas(remote, durablePath('missing-note')));
        expect(yield* remoteHas(remote, durablePath('pushed-note'))).toBe(true);
        expect(yield* remoteHas(remote, durablePath('lost-note'))).toBe(false);
        expect(yield* gitIn(remote, 'show', `main:${durablePath('missing-note')}`)).toContain(
          'This note waited for its push when the volume was lost.',
        );
        yield* eventually(
          'the recovery file to settle',
          Effect.map(fs.exists(path.join(second.home, ...TEAM_MEMORY_RECOVERY_PATH)), exists => !exists),
        );
        // Any caller reads a restored handoff by URI.
        expect(yield* second.read(handoffs.before)).toContain('Handoff written before the snapshot.');
        expect(yield* second.read(handoffs.after)).toContain('Handoff written after the snapshot.');
        expect(
          yield* second.read(`threadnote://user/${USER}/memories/shared/${SHARE}/${durablePath('missing-note')}`),
        ).toContain('This note waited for its push');
        // The feed continues after the restored sequence: the share clone of the new volume is the next batch, and the
        // sequence of the lost batch, which never reached the feed, goes to it. The clone batch leaves out the file
        // that recovery restores; the restored commit is the batch after it.
        yield* uploadedThrough(second.role, handoffs.lost + 1);
        const records = yield* feedRecords(objectStore);
        // Retention dropped the records that snapshot 3 covers.
        expect(EffectArray.map(records, record => record.sequence)).toEqual([4, 5, 6, 7]);
        expect(records[2]).toMatchObject({kind: 'remote'});
        expect(JSON.stringify(records[2])).not.toContain('missing-note');
        expect(records[3]).toMatchObject({changes: [{path: durablePath('missing-note')}], kind: 'durable'});
        const next = yield* second.remember('handoff', 'recovery-next', 'A handoff after the recovery.');
        expect(Number(next.sequence)).toBe(handoffs.lost + 2);
        // The new volume writes in a new epoch: the lost operation reports `lost`, never the state of the batch that
        // took its sequence, and the restored operation is settled.
        expect(next.operationId).toMatch(/^tm-[0-9a-f]{8}-\d+$/u);
        expect(yield* second.status(handoffs.lostOperation)).toMatchObject({state: 'lost'});
        expect(yield* second.status(handoffs.missingOperation)).toMatchObject({state: 'settled'});
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'an update that was committed but not pushed restores when Git still has the pushed version, and is a conflict when Git changed it since',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-recovery-update-'});
        const remote = yield* makeBareShareRemote(root, SHARE, SEED);
        const objectStore = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
        const durablePath = (topic: string) => `durable/projects/${PROJECT}/${topic}.md`;

        // The first volume pushes two memories, then updates both while the share cannot push, publishes a snapshot
        // that covers the updates, and is lost.
        const updates = yield* Effect.scoped(
          Effect.gen(function* () {
            const git = yield* makeControlledGit;
            const first = yield* startWriter(root, 'volume-1', remote, objectStore, git.runner);
            yield* first.remember('durable', 'kept-note', 'The kept note, first version.');
            yield* first.remember('durable', 'raced-note', 'The raced note, first version.');
            yield* eventually('both notes in Git', remoteHas(remote, durablePath('raced-note')));
            yield* eventually(
              'the pushes to settle',
              Effect.map(first.role.writer.shareStatuses, statuses =>
                EffectArray.every(statuses, status => status.unpushedCommits === 0),
              ),
            );
            git.state.blockPush = true;
            const kept = yield* first.remember('durable', 'kept-note', 'The kept note, second version.');
            const raced = yield* first.remember('durable', 'raced-note', 'The raced note, second version.');
            yield* first.role.snapshots.publish;
            return {kept: kept.operationId, raced: raced.operationId};
          }),
        );
        expect(yield* gitIn(remote, 'show', `main:${durablePath('kept-note')}`)).toContain('first version');

        // A laptop changes the raced note in Git after the snapshot.
        const laptop = path.join(root, 'laptop');
        yield* runCommand('git', ['clone', remote, laptop]);
        yield* gitIdentity(laptop);
        const racedFile = path.join(laptop, ...EffectString.split('/')(durablePath('raced-note')));
        yield* fs.writeFileString(
          racedFile,
          EffectString.replace(
            'The raced note, first version.',
            'The raced note, laptop version.',
          )(yield* fs.readFileString(racedFile)),
        );
        yield* gitIn(laptop, 'commit', '-am', 'laptop edit');
        yield* gitIn(laptop, 'push', 'origin', 'HEAD:main');

        const second = yield* startWriter(root, 'volume-2', remote, objectStore, (yield* makeControlledGit).runner);
        yield* eventually(
          'the kept update in Git',
          Effect.map(
            runCommand('git', ['-C', remote, 'show', `main:${durablePath('kept-note')}`], {allowFailure: true}),
            result => EffectString.includes('The kept note, second version.')(result.stdout),
          ),
        );
        yield* eventually(
          'the recovery file to settle',
          Effect.map(fs.exists(path.join(second.home, ...TEAM_MEMORY_RECOVERY_PATH)), exists => !exists),
        );
        // Git keeps the laptop version; the restored update is a share conflict, and its operation says so.
        expect(yield* gitIn(remote, 'show', `main:${durablePath('raced-note')}`)).toContain('laptop version');
        expect(yield* second.status(updates.raced)).toMatchObject({state: 'conflict'});
        expect(yield* second.status(updates.kept)).toMatchObject({state: 'settled'});
        const conflicts = yield* second.role.writer.shareConflicts(SHARE);
        expect(JSON.stringify(conflicts)).toContain('raced-note');
        // Readers that follow the feed hold the restored version; a `remote` record moves them to the Git version that
        // the writer serves, since the clone batch left the restored path out.
        yield* uploadedThrough(second.role, second.role.writer.journal.lastSequence());
        const raced = EffectArray.filter(
          yield* feedRecords(objectStore),
          record =>
            record.kind === 'remote' &&
            EffectArray.some(record.changes, change => change.path === durablePath('raced-note')),
        );
        expect(raced).toHaveLength(1);
        expect(JSON.stringify(raced[0])).toContain('The raced note, laptop version.');
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'an unpushed update whose remote change was fetched but not integrated before the snapshot restores as a conflict',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-recovery-fetched-'});
        const remote = yield* makeBareShareRemote(root, SHARE, SEED);
        const objectStore = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
        const notePath = `durable/projects/${PROJECT}/fetched-note.md`;

        const update = yield* Effect.scoped(
          Effect.gen(function* () {
            const git = yield* makeControlledGit;
            const first = yield* startWriter(root, 'volume-1', remote, objectStore, git.runner);
            yield* first.remember('durable', 'fetched-note', 'The fetched note, first version.');
            yield* eventually('the note in Git', remoteHas(remote, notePath));
            yield* eventually(
              'the push to settle',
              Effect.map(first.role.writer.shareStatuses, statuses =>
                EffectArray.every(statuses, status => status.unpushedCommits === 0),
              ),
            );
            git.state.blockPush = true;
            const written = yield* first.remember('durable', 'fetched-note', 'The fetched note, writer version.');

            // A laptop changes the note; the writer fetches it but does not integrate it before the snapshot.
            const laptop = path.join(root, 'laptop');
            yield* runCommand('git', ['clone', remote, laptop]);
            yield* gitIdentity(laptop);
            const file = path.join(laptop, ...EffectString.split('/')(notePath));
            yield* fs.writeFileString(
              file,
              EffectString.replace(
                'The fetched note, first version.',
                'The fetched note, laptop version.',
              )(yield* fs.readFileString(file)),
            );
            yield* gitIn(laptop, 'commit', '-am', 'laptop edit');
            yield* gitIn(laptop, 'push', 'origin', 'HEAD:main');
            const worktree = first.role.writer.shareWorktree(SHARE);
            if (worktree === undefined) return yield* Effect.die(new Error('The share is not served.'));
            yield* gitIn(worktree, 'fetch', 'origin', 'main');
            yield* first.role.snapshots.publish;
            return written.operationId;
          }),
        );

        const second = yield* startWriter(root, 'volume-2', remote, objectStore, (yield* makeControlledGit).runner);
        yield* eventually(
          'the recovery file to settle',
          Effect.map(fs.exists(path.join(second.home, ...TEAM_MEMORY_RECOVERY_PATH)), exists => !exists),
        );
        // Git keeps the laptop version, and the writer version is a share conflict, never committed over it.
        expect(yield* gitIn(remote, 'show', `main:${notePath}`)).toContain('laptop version');
        expect(yield* second.status(update)).toMatchObject({state: 'conflict'});
        expect(JSON.stringify(yield* second.role.writer.shareConflicts(SHARE))).toContain('fetched-note');
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'ten publish notifications in one second cause one refresh, one change-feed record, and one snapshot, and the new memory reads at once',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-notify-'});
        const remote = yield* makeBareShareRemote(root, SHARE, SEED);
        const local = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
        // Retention deletes a record once a snapshot covers it, so the test keeps every uploaded record.
        const uploads: {readonly key: string; readonly bytes: Uint8Array}[] = [];
        const objectStore: TeamMemoryObjectStore = {
          ...local,
          put: (key, bytes) =>
            Effect.tap(
              local.put(key, bytes),
              Effect.sync(() => uploads.push({bytes, key})),
            ),
        };
        const git = yield* makeControlledGit;
        const writer = yield* startWriter(root, 'volume', remote, objectStore, git.runner, {
          snapshotIntervalMilliseconds: 3000,
        });
        const fixture = yield* makeTeamMemoryFixture({
          requestRefresh: writer.role.writer.requestRefresh,
          shares: [SHARE],
        });
        // The writer pushed its onboarding commit, and the feed holds the clone batch, before the laptop clones.
        yield* eventually(
          'the onboarding push',
          Effect.map(writer.role.writer.shareStatuses, statuses =>
            EffectArray.every(statuses, status => status.unpushedCommits === 0),
          ),
        );
        yield* uploadedThrough(writer.role, writer.role.writer.journal.lastSequence());

        // A laptop publishes a new memory and an edit from a second clone of the remote.
        const laptop = path.join(root, 'laptop');
        yield* runCommand('git', ['clone', remote, laptop]);
        yield* gitIdentity(laptop);
        const newPath = `durable/projects/${PROJECT}/release-freeze.md`;
        yield* fs.writeFileString(
          path.join(laptop, newPath),
          'MEMORY\nkind: durable\nstatus: active\nproject: mobile-app\ntopic: release-freeze\nmemory_id: tn_mobile_release_freeze\n\nThe release train freezes on Wednesday evening.\n',
        );
        const trainPath = path.join(laptop, 'durable', 'projects', PROJECT, 'release-train.md');
        yield* fs.writeFileString(
          trainPath,
          EffectString.replace('every Thursday at noon', 'every Friday at nine')(SEED),
        );
        yield* gitIn(laptop, 'add', '.');
        yield* gitIn(laptop, 'commit', '-m', 'laptop publish');
        yield* gitIn(laptop, 'push', 'origin', 'HEAD:main');

        const fetchesBefore = git.state.fetches;
        const feedBefore = writer.role.feed.uploadedThrough();
        for (let index = 0; index < 10; index += 1) {
          const response = yield* fixture.request({
            body: {share: SHARE},
            path: TEAM_MEMORY_PUBLISH_NOTIFICATION_PATH,
            token: null,
          });
          expect(response.status).toBe(202);
          yield* Effect.sleep(Duration.millis(90));
        }
        yield* uploadedThrough(writer.role, feedBefore + 1);
        // A snapshot of the clone batch alone may publish before the laptop change; it is not counted.
        const laterSnapshots = Effect.map(objectStore.list(SNAPSHOT_PREFIX), keys =>
          EffectArray.filter(keys, key => key !== snapshotKey(feedBefore)),
        );
        yield* eventually(
          'one snapshot',
          Effect.map(laterSnapshots, keys => keys.length === 1),
        );
        // Wait past another debounce and snapshot window: nothing more happens.
        yield* Effect.sleep(Duration.millis(4000));
        // One refresh: a fetch of the share branch and a fetch of the proposal branches.
        expect(git.state.fetches - fetchesBefore).toBe(2);
        expect(writer.role.feed.uploadedThrough()).toBe(feedBefore + 1);
        const snapshots = yield* laterSnapshots;
        expect(snapshots).toHaveLength(1);
        expect(snapshots[0]).toMatch(new RegExp(`${feedBefore + 1}\\.json$`, 'u'));
        const records = EffectArray.flatMap(uploads, upload => {
          const record = EffectString.startsWith(CHANGE_FEED_PREFIX)(upload.key)
            ? decodeChangeFeedRecord(upload.bytes)
            : undefined;
          return record !== undefined && record.sequence > feedBefore ? [record] : [];
        });
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({kind: 'remote'});
        expect(EffectArray.map(records[0]?.changes ?? [], change => change.path).sort()).toEqual(
          [newPath, `durable/projects/${PROJECT}/release-train.md`].sort(),
        );
        expect(yield* writer.read(`threadnote://user/${USER}/memories/shared/${SHARE}/${newPath}`)).toContain(
          'The release train freezes on Wednesday evening.',
        );
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );

  effectIt.effect(
    'volume recovery keeps retrying a failed recovery file write, reports its pending memories, and gives up the memories of a share that left the config',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* makeWriterRoleHome(USER);
        const otherRoot = `threadnote://user/${USER}/memories/shared/other`;
        const entry = (root: string) => ({
          content: 'MEMORY\ntopic: restored\n',
          path: 'durable/projects/demo/restored.md',
          unpushed: true,
          uri: `${root}/durable/projects/demo/restored.md`,
        });
        // The write of share other has sequence 1 on the lost volume, whose operation IDs had no epoch.
        const parts = [
          {entries: [entry(ROOT)], name: 'share/docs'},
          {entries: [{...entry(otherRoot), sequence: 1}], name: 'share/other'},
        ];
        const manifestParts = [];
        for (const part of parts) {
          const archive = encodeSnapshotArchive(part.entries);
          const hash = sha256HexSync(archive);
          yield* home.objectStore.put(snapshotPartKey(hash), archive);
          manifestParts.push({hash, name: part.name, size: archive.length});
        }
        yield* home.objectStore.put(
          snapshotKey(1),
          new TextEncoder().encode(JSON.stringify({createdAt: 0, format: 1, parts: manifestParts, sequence: 1})),
        );
        // The first restore of share docs cannot read Git, so it waits and retries.
        let logFailures = 1;
        const git = makeScriptedShareGit(
          () => Effect.succeed(gitResult()),
          call => {
            if (call.args[0] !== 'log' || logFailures === 0) return undefined;
            logFailures -= 1;
            return Effect.succeed(gitResult('', 128, 'fatal: cannot read the log'));
          },
        );
        const role = yield* startScriptedWriterRole(home, {git: git.runner});
        const recoveryFile = path.join(home.home, ...TEAM_MEMORY_RECOVERY_PATH);
        const durablesInFile = Effect.map(fs.readFileString(recoveryFile), text => JSON.parse(text).durables.length);
        yield* untilTrue('the first restore try', () => logFailures === 0);
        expect(role.recovery.pendingCount()).toBe(2);
        expect(structured(yield* role.writer.writeStatus('tm-1'))).toMatchObject({state: 'pending'});
        const http = yield* makeTeamMemoryFixture({pendingRestores: role.recovery.pendingCount, shares: ['docs']});
        expect(JSON.parse((yield* http.request({path: '/healthz/shares'})).body)).toMatchObject({pendingRestores: 2});

        // The recovery file cannot be replaced while the restore settles share docs; the restore keeps retrying.
        // The first try still writes the file after its Git call, and that write can land between these two steps.
        yield* Effect.andThen(
          fs.remove(recoveryFile, {force: true}),
          fs.makeDirectory(path.join(recoveryFile, 'blocked'), {recursive: true}),
        ).pipe(Effect.retry({times: 1}));
        // The retry waits on the test clock; the clock moves until the step happened, however late the fiber sleeps.
        const advanceUntil = (what: string, check: Effect.Effect<boolean>) =>
          untilTrue(what, () => Effect.andThen(TestClock.adjust(Duration.seconds(5)), check));
        yield* advanceUntil(
          'the settled restore of share docs',
          Effect.sync(() => role.recovery.pendingCount() === 1),
        );
        yield* settleFibers;
        yield* fs.remove(recoveryFile, {recursive: true});
        yield* advanceUntil(
          'the recovery file',
          Effect.map(
            Effect.orElseSucceed(durablesInFile, () => 0),
            count => count === 1,
          ),
        );

        // Share other left the config: its memory is given up and kept for the operator.
        yield* role.onboarding.retainRefreshes(new Set(['docs']));
        expect(role.recovery.pendingCount()).toBe(0);
        expect(yield* fs.exists(recoveryFile)).toBe(false);
        // The given-up write is lost, never settled.
        expect(structured(yield* role.writer.writeStatus('tm-1'))).toMatchObject({state: 'lost'});
        const dropped = yield* fs.readFileString(
          path.join(home.home, 'threadnote', 'team-memory', 'recovery-dropped.json'),
        );
        expect(JSON.parse(dropped)).toMatchObject([{share: 'other', uri: entry(otherRoot).uri}]);
        expect(JSON.parse((yield* http.request({path: '/healthz/shares'})).body)).toMatchObject({pendingRestores: 0});
      }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.live(
    'the daily handoff cleanup journals its archive and delete, and a restored volume does not bring a removed handoff back',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const store = yield* ResourceStore;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-recovery-cleanup-'});
        const remote = yield* makeBareShareRemote(root, SHARE, SEED);
        const objectStore = yield* makeLocalDirectoryObjectStore(path.join(root, 'bucket'));
        const handoffs = `threadnote://user/${USER}/memories/handoffs`;
        const dated = (status: 'active' | 'archived', topic: string, days: number, body: string) =>
          `MEMORY\nkind: handoff\nstatus: ${status}\nproject: ${PROJECT}\ntopic: ${topic}\nsource_agent_client: cursor\ntimestamp: ${new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString()}\n\n${body}\n`;
        const blocked = `${handoffs}/active/${PROJECT}/blocked-branch.md`;
        const expired = `${handoffs}/archived/${PROJECT}/threadnote-expired.md`;
        const kept = `${handoffs}/active/${PROJECT}/kept-branch.md`;

        const archive = yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* startWriter(root, 'volume-1', remote, objectStore, (yield* makeControlledGit).runner);
            const location = {account: 'local', home: first.home, user: USER};
            yield* store.write(location, blocked, dated('active', 'blocked-branch', 46, 'blockers: waiting for QA'), {
              mode: 'upsert',
            });
            yield* store.write(location, expired, dated('archived', 'expired', 31, 'task: done'), {mode: 'upsert'});
            yield* store.write(location, kept, dated('active', 'kept-branch', 1, 'task: still going'), {
              mode: 'upsert',
            });
            // The snapshot holds all three handoffs; the cleanup comes after it, in the change feed only.
            yield* first.role.snapshots.publish;
            const result = yield* runTeamMemoryHandoffCleanup(
              {account: 'local', agentContextHome: first.home, user: USER},
              first.role.writer,
            );
            expect(result).toEqual({archived: [blocked], deleted: [expired]});
            yield* uploadedThrough(first.role, first.role.writer.journal.lastSequence());
            const records = yield* feedRecords(objectStore);
            const changes = EffectArray.flatMap(records, record =>
              record.kind === 'handoff' ? EffectArray.map(record.changes, change => [change.uri, change.op]) : [],
            );
            expect(changes).toContainEqual([blocked, 'delete']);
            expect(changes).toContainEqual([expired, 'delete']);
            const upserts = EffectArray.filter(changes, ([uri, op]) => op === 'upsert' && uri !== kept);
            expect(upserts).toHaveLength(1);
            return String(upserts[0]?.[0]);
          }),
        );
        expect(archive).toContain(`/handoffs/archived/${PROJECT}/`);

        const second = yield* startWriter(root, 'volume-2', remote, objectStore, (yield* makeControlledGit).runner);
        const location = {account: 'local', home: second.home, user: USER};
        const read = (uri: string) => Effect.map(store.read(location, uri).pipe(Effect.option), Option.getOrUndefined);
        expect(yield* read(blocked)).toBeUndefined();
        expect(yield* read(expired)).toBeUndefined();
        expect(yield* read(archive)).toContain('blockers: waiting for QA');
        expect(yield* read(kept)).toContain('task: still going');
        // Any caller reads a restored handoff by URI.
        expect(yield* second.read(kept)).toContain('task: still going');
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.effect(
    'a remote feed record with the content of an unpushed restored write keeps that write restorable',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* makeWriterRoleHome(USER);
        const relativePath = 'durable/projects/demo/restored.md';
        const content = 'MEMORY\ntopic: restored\n';
        const archive = encodeSnapshotArchive([
          {content, path: relativePath, sequence: 1, unpushed: true, uri: `${ROOT}/${relativePath}`},
        ]);
        const hash = sha256HexSync(archive);
        yield* home.objectStore.put(snapshotPartKey(hash), archive);
        yield* home.objectStore.put(
          snapshotKey(1),
          new TextEncoder().encode(
            JSON.stringify({
              createdAt: 0,
              format: 1,
              parts: [{hash, name: 'share/docs', size: archive.length}],
              sequence: 1,
            }),
          ),
        );
        // The writer lost its own store-follow marker and journaled the restored file as a remote change.
        yield* home.objectStore.put(
          changeFeedKey(2),
          new TextEncoder().encode(
            JSON.stringify({
              at: 0,
              changes: [
                {body: content, op: 'upsert', path: relativePath, share: 'docs', uri: `${ROOT}/${relativePath}`},
              ],
              format: 1,
              kind: 'remote',
              sequence: 2,
            }),
          ),
        );
        // Git cannot read the log, so the restore waits and the recovery file keeps the entry.
        const git = makeScriptedShareGit(
          () => Effect.succeed(gitResult()),
          call => (call.args[0] === 'log' ? Effect.succeed(gitResult('', 128, 'fatal: no log')) : undefined),
        );
        const role = yield* startScriptedWriterRole(home, {git: git.runner});
        expect(role.recovery.pendingSequence(1)).toBe(true);
        const file = JSON.parse(yield* fs.readFileString(path.join(home.home, ...TEAM_MEMORY_RECOVERY_PATH)));
        expect(file.durables).toMatchObject([{path: relativePath, sequence: 1}]);
      }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.live(
    'a finished purge does not come back on a new volume',
    () =>
      Effect.gen(function* () {
        const {git, remote, root, start} = yield* setup();
        let leaked = '';
        yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* start('volume-1');
            yield* writeLeakedNote(first);
            leaked = yield* (yield* FileSystem.FileSystem).readFileString(`${first.worktree}/${LEAKED}`);
            const handoff = yield* first.remember('handoff', 'leaked-handoff', SECRET);
            yield* first.role.snapshots.publish;
            expect(yield* purge(first)).toMatchObject({state: 'success'});
            expect(yield* purge(first, String(handoff.memoryUri))).toMatchObject({state: 'success'});
            yield* first.remember('handoff', 'later-handoff', 'A handoff after both purges.');
            yield* uploadedThrough(first.role, first.role.writer.journal.lastSequence());
          }),
        );
        const forced = forcedPushes(git).length;
        const second = yield* start('volume-2');
        yield* eventually('the share to settle', settled(second));
        expect(yield* second.read(LEAKED_URI)).not.toContain('persimmon');
        expect(yield* second.read(`${ROOT}/${file('after-note')}`)).toContain('after the leak');
        expect(yield* leaksIn(`${root}/volume-2`)).toEqual([]);
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
        expect(forcedPushes(git)).toHaveLength(forced);

        // The purge records of the object store alone still refuse the memory that an old laptop pushes back, also
        // without the tombstone file.
        const laptop = yield* laptopClone(root, remote);
        yield* gitIn(laptop, 'rm', '--quiet', SHARE_PURGE_TOMBSTONE_FILE);
        yield* laptopWrites(laptop, LEAKED, leaked);
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
        yield* second.role.writer.requestRefresh(SHARE);
        yield* eventually(
          'the purge of the returned file',
          Effect.sync(() => forcedPushes(git).length === forced + 1),
        );
        yield* eventually('the share to settle again', settled(second));
        expect(yield* second.read(LEAKED_URI)).not.toContain('persimmon');
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
        expect(yield* remoteHas(remote, SHARE_PURGE_TOMBSTONE_FILE)).toBe(true);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a share moves to a new remote with a new empty volume and the same object store',
    () =>
      Effect.gen(function* () {
        const {bucket, objectStore, remote, root, start} = yield* setup();
        const {handoffUri, leaked} = yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* start('volume-1');
            yield* writeLeakedNote(first);
            const leaked = yield* (yield* FileSystem.FileSystem).readFileString(`${first.worktree}/${LEAKED}`);
            const handoff = yield* first.remember('handoff', 'moved-handoff', 'A handoff that moves with the share.');
            expect(yield* purge(first)).toMatchObject({state: 'success'});
            yield* eventually('the share to settle', settled(first));
            yield* uploadedThrough(first.role, first.role.writer.journal.lastSequence());
            return {handoffUri: String(handoff.memoryUri), leaked};
          }),
        );
        // The commands of the guide: only the share branch goes to the new, empty repository.
        const moved = `${root}/remote/moved.git`;
        const copy = `${root}/share.git`;
        yield* runCommand('git', ['init', '--quiet', '--bare', '-b', 'main', moved]);
        yield* runCommand('git', [
          'clone',
          '--quiet',
          '--bare',
          '--single-branch',
          '--no-tags',
          '--branch',
          'main',
          remote,
          copy,
        ]);
        yield* gitIn(copy, 'push', '--quiet', moved, 'refs/heads/main');
        const oldRefs = yield* gitIn(remote, 'for-each-ref');

        const second = yield* start('volume-2', [], objectStore, moved);
        yield* eventually('the share to settle on the new remote', settled(second));
        yield* eventually(
          'the restores',
          Effect.sync(() => second.role.recovery.pendingCount() === 0),
        );
        expect(yield* gitIn(second.worktree, 'remote', 'get-url', 'origin')).toBe(moved);
        expect(yield* second.read(`${ROOT}/${file('after-note')}`)).toContain('after the leak');
        expect(yield* second.recall('the note before the leak')).toContain('before-note');
        expect(yield* second.read(handoffUri)).toContain('moves with the share');
        expect(yield* second.read(LEAKED_URI)).not.toContain('persimmon');
        expect(yield* leaksIn(`${root}/volume-2`)).toEqual([]);

        expect(yield* second.remember('durable', 'leaked-note', SECRET)).toMatchObject({failureCode: 'content-purged'});

        // An old clone brings the purged file to the new remote: the server purges it there.
        const laptop = yield* laptopClone(root, moved);
        yield* laptopWrites(laptop, LEAKED, leaked);
        yield* gitIn(laptop, 'push', '--quiet', 'origin', 'HEAD:main');
        yield* second.role.writer.requestRefresh(SHARE);
        yield* eventually(
          'the returned file to leave the new remote',
          Effect.map(remoteHas(moved, LEAKED), has => !has),
        );
        yield* eventually('the share to settle again', settled(second));
        expect(yield* second.read(LEAKED_URI)).not.toContain('persimmon');
        expect(yield* gitLeaks(moved, 'reachable')).toEqual([]);

        // A new write and a new purge go to the new remote only.
        const written = yield* second.remember('durable', 'next-note', 'A note after the move.');
        yield* eventually('the new note in the new remote', remoteHas(moved, file('next-note')));
        yield* eventually('the write to settle', settled(second));
        expect(yield* purge(second, String(written.memoryUri))).toMatchObject({share: SHARE, state: 'success'});
        expect(yield* remoteHas(moved, file('next-note'))).toBe(false);
        expect(yield* gitLeaks(moved, 'reachable', file('next-note'))).toEqual([]);
        expect(yield* leaksIn(bucket)).toEqual([]);
        expect(yield* gitIn(remote, 'for-each-ref')).toBe(oldRefs);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a handoff that was written after its purge survives a volume loss, and the cleanup waits for every configured share',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const {bucket, remote, root, start} = yield* setup();
        const platform = yield* makeBareShareRemote(
          root,
          'platform',
          EffectString.replaceAll('release_train', 'platform_train')(SEED),
        );
        yield* fs.rename(platform, `${platform}.away`);
        const shares = [{id: 'platform', remote: platform}];
        const {id, uri} = yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* start('volume-1', shares);
            const leaked = yield* first.remember('handoff', 'branch-x', SECRET);
            yield* first.role.snapshots.publish;
            const started = yield* first.role.purges.start({reason: REASON, target: String(leaked.memoryUri)});
            // The other share is not served, so no snapshot can replace the old ones yet.
            yield* eventually(
              'the purge to wait for the other share',
              Effect.sync(() => first.role.purges.status(started.id)?.waitingFor === 'share'),
            );
            expect(yield* leaksIn(bucket)).not.toEqual([]);
            const newer = yield* first.remember('handoff', 'branch-x', 'The harmless handoff.');
            expect(newer.memoryUri).toBe(leaked.memoryUri);
            yield* uploadedThrough(first.role, first.role.writer.journal.lastSequence());
            return {id: started.id, uri: String(leaked.memoryUri)};
          }),
        );
        const second = yield* start('volume-2', shares);
        expect(yield* second.read(uri)).toContain('The harmless handoff.');
        expect(second.role.purges.status(id)).toMatchObject({steps: {delete: 'done', objects: 'pending'}});
        yield* fs.rename(`${platform}.away`, platform);
        yield* second.onboard;
        yield* eventually('the purge', finished(second.role, id));
        expect(second.role.purges.status(id)).toMatchObject({state: 'success'});
        expect(yield* second.read(uri)).toContain('The harmless handoff.');
        expect(yield* leaksIn(bucket)).toEqual([]);
        expect(yield* leaksIn(`${root}/volume-2`)).toEqual([]);
        expect(yield* remoteHas(remote, LEAKED)).toBe(false);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );

  effectIt.live(
    'a purge that a volume loss cuts short deletes at once, rewrites Git when the share is served, and cleans the object store after the restores',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const {bucket, git, remote, root, start} = yield* setup();
        const platform = yield* makeBareShareRemote(
          root,
          'platform',
          EffectString.replaceAll('release_train', 'platform_train')(SEED),
        );
        const shares = [{id: 'platform', remote: platform}];
        const id = yield* Effect.scoped(
          Effect.gen(function* () {
            const first = yield* start('volume-1', shares);
            yield* first.remember('durable', 'after-note', 'The note after the leak.');
            yield* eventually('the share to settle', settled(first));
            // The snapshot holds the memory as a write that Git lacks, so volume recovery would restore it.
            git.state.blockPush = true;
            yield* first.remember('durable', 'leaked-note', SECRET);
            yield* first.remember('durable', 'platform-note', 'A platform note that Git lacks.', 'platform');
            yield* first.role.snapshots.publish;
            git.state.blockPush = false;
            git.state.onPush = (args, worktree) =>
              Effect.succeed(
                EffectString.endsWith('platform')(worktree) ||
                  EffectArray.some(args, EffectString.startsWith('--force'))
                  ? gitResult('', 128, 'fatal: unable to access the remote')
                  : undefined,
              );
            yield* eventually('the leaked note in Git', remoteHas(remote, LEAKED));
            const started = yield* first.role.purges.start({reason: REASON, target: LEAKED_URI});
            yield* eventually(
              'the purge to wait for the remote',
              Effect.sync(() => first.role.purges.status(started.id)?.waitingFor === 'git-remote'),
            );
            return started.id;
          }),
        );
        git.state.onPush = undefined;

        // On the new volume, the other share cannot be cloned, so its restore stays pending.
        yield* fs.rename(platform, `${platform}.away`);
        const second = yield* start('volume-2', shares);
        expect(yield* second.read(LEAKED_URI)).not.toContain('kumquat');
        expect(yield* leaksIn(`${root}/volume-2/threadnote`)).toEqual([]);
        yield* eventually(
          'the purge to wait for the restores',
          Effect.sync(() => second.role.purges.status(id)?.waitingFor === 'pending-restores'),
        );
        expect(second.role.purges.status(id)).toMatchObject({
          state: 'waiting',
          steps: {clean: 'done', delete: 'done', objects: 'pending', push: 'done'},
        });
        expect(yield* gitLeaks(remote, 'reachable')).toEqual([]);
        expect((yield* second.role.writer.shareStatuses)[0]).toMatchObject({
          purge: {id, state: 'waiting', waitingFor: 'pending-restores'},
        });
        expect(yield* leaksIn(bucket)).not.toEqual([]);
        // A new purge is refused and names the restores.
        const refused = yield* Effect.flip(
          second.role.purges.start({reason: REASON, target: `${ROOT}/${file('after-note')}`}),
        );
        expect(refused.code).toBe('pending-restores');
        expect(refused.message).toContain('1 memories');
        expect(yield* second.read(`${ROOT}/${file('after-note')}`)).toContain('after the leak');

        yield* fs.rename(`${platform}.away`, platform);
        yield* second.onboard;
        yield* eventually('the purge', finished(second.role, id));
        expect(second.role.purges.status(id)).toMatchObject({state: 'success'});
        yield* eventually('the platform note in Git', remoteHas(platform, file('platform-note')));
        expect(yield* leaksIn(bucket)).toEqual([]);
        expect(yield* leaksIn(`${root}/volume-2`)).toEqual([]);
      }).pipe(provideTestLayer(ApplicationLayer)),
    240_000,
  );
});
