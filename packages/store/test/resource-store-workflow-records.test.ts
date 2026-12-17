import {cryptoLayer} from '@threadnote/platform/crypto';
import {Array as EffectArray} from 'effect';
import * as BunServices from '@effect/platform-bun/BunServices';
import {it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, Layer, Path} from 'effect';
import {expect} from 'vitest';
import {ChildEnvironmentPolicy} from '@threadnote/platform/child-environment-policy';
import {RuntimeEntrypoint} from '@threadnote/platform/runtime-entrypoint';
import {SystemInfo} from '@threadnote/platform/system';
import {ResourceRecallInvalidation} from '@threadnote/store/resource/recall-invalidation';
import {ResourceStore} from '@threadnote/store/resource-store';

const URI = 'threadnote://user/tester/memories/durable/projects/demo/run-plan.md';
const ARCHIVE_URI = 'threadnote://user/tester/memories/durable/archived/demo/run-plan.md';
const MEMORIES = 'threadnote://user/tester/memories';

const platformLayer = Layer.merge(BunServices.layer, cryptoLayer);
const systemLayer = SystemInfo.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(RuntimeEntrypoint, {developmentEntrypoint: 'resource-store-workflow-records.test.ts'}),
      Layer.succeed(ChildEnvironmentPolicy, {
        preserveIntendedChild: environment => ({...environment}),
        sanitizeExternal: environment => ({...environment}),
      }),
    ),
  ),
);

const withStore = <A, E, R>(
  use: (input: {
    readonly expired: string[];
    readonly file: (root: 'memories' | 'workflow-records') => string;
    readonly location: {readonly account: string; readonly home: string; readonly user: string};
    readonly store: ResourceStore['Service'];
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const expired: string[] = [];
    const dependencies = Layer.mergeAll(
      platformLayer,
      systemLayer,
      Layer.succeed(ResourceRecallInvalidation, {
        expire: (_home, _includeInactive, uris) => Effect.sync(() => void expired.push(...uris)),
      }),
    );
    const context = yield* Layer.build(
      Layer.merge(dependencies, ResourceStore.layer.pipe(Layer.provide(dependencies))),
    );
    return yield* Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'store-workflow-records-'});
      return yield* use({
        expired,
        file: root =>
          path.join(home, 'data', 'local', 'user', 'tester', root, 'durable', 'projects', 'demo', 'run-plan.md'),
        location: {account: 'local', home, user: 'tester'},
        store: yield* ResourceStore,
      });
    }).pipe(Effect.provide(context));
  });

effectIt.effect('a workflow record keeps its exact URI and stays out of every inventory', () =>
  withStore(({expired, file, location, store}) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* store.write(location, URI, 'plan one', {mode: 'create', workflowRecord: true});
      expect(yield* fs.exists(file('workflow-records'))).toBe(true);
      expect(yield* fs.exists(file('memories'))).toBe(false);
      expect(yield* store.read(location, URI)).toBe('plan one');
      expect((yield* store.stat(location, URI)).uri).toBe(URI);
      expect(yield* store.readBounded(location, URI, 64)).toEqual({content: 'plan one', truncated: false});

      yield* store.makeDirectory(location, `${MEMORIES}/durable/projects/demo`);
      expect(
        EffectArray.filter(yield* store.list(location, MEMORIES, {recursive: true}), entry => entry.type === 'file'),
      ).toEqual([]);
      expect(yield* store.list(location, `${MEMORIES}/durable/projects/demo`, {workflowRecords: true})).toMatchObject([
        {type: 'file', uri: URI},
      ]);
      expect(yield* store.glob(location, MEMORIES, '**/*.md')).toEqual([]);
      expect(yield* store.grep(location, MEMORIES, 'plan')).toEqual([]);

      // A later writer needs only the URI; the record keeps its place and its fences.
      const expectedFingerprint = yield* store.fingerprint('plan one');
      yield* store.write(location, URI, 'plan two', {mode: 'replace', expectedFingerprint});
      expect(yield* fs.readFileString(file('workflow-records'))).toBe('plan two');
      expect((yield* store.write(location, URI, 'x', {mode: 'create'}).pipe(Effect.flip))._tag).toBe(
        'ResourceAlreadyExists',
      );
      expect(expired).toEqual([]);
    }),
  ),
);

effectIt.effect('a checked batch archives a record and leaves an unmigrated file in its place', () =>
  withStore(({expired, file, location, store}) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* store.write(location, URI, 'plan', {mode: 'create'});
      expect(expired).toContain(URI);
      yield* store.write(location, URI, 'plan two', {mode: 'replace', workflowRecord: true});
      expect(yield* fs.readFileString(file('memories'))).toBe('plan two');
      expect(yield* fs.exists(file('workflow-records'))).toBe(false);

      yield* store.mutateChecked(
        location,
        [
          {type: 'write', uri: ARCHIVE_URI, content: 'old plan', options: {mode: 'create', workflowRecord: true}},
          {type: 'remove', uri: URI, options: {expectedFingerprint: yield* store.fingerprint('plan two')}},
        ],
        Effect.void,
      );
      expect(yield* store.read(location, ARCHIVE_URI)).toBe('old plan');
      expect((yield* store.read(location, URI).pipe(Effect.flip))._tag).toBe('ResourceNotFound');
      yield* store.remove(location, ARCHIVE_URI);
      expect((yield* store.stat(location, ARCHIVE_URI).pipe(Effect.flip))._tag).toBe('ResourceNotFound');
    }),
  ),
);

effectIt.effect('a removal leaves no second copy of the same address', () =>
  withStore(({file, location, store}) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      yield* store.write(location, URI, 'old copy', {mode: 'create', workflowRecord: true});
      yield* store.makeDirectory(location, `${MEMORIES}/durable/projects/demo`);
      yield* fs.writeFileString(file('memories'), 'current copy');
      yield* store.remove(location, URI);
      expect((yield* store.read(location, URI).pipe(Effect.flip))._tag).toBe('ResourceNotFound');
    }),
  ),
);
