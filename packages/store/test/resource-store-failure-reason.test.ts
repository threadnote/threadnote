import * as BunServices from '@effect/platform-bun/BunServices';
import {it} from '@effect/vitest';
import {Effect, FileSystem, Layer, PlatformError} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {expect} from 'vitest';
import {ChildEnvironmentPolicy} from '@threadnote/platform/child-environment-policy';
import {cryptoLayer} from '@threadnote/platform/crypto';
import {RuntimeEntrypoint} from '@threadnote/platform/runtime-entrypoint';
import {SystemInfo} from '@threadnote/platform/system';
import {ResourceRecallInvalidation} from '@threadnote/store/resource/recall-invalidation';
import {ResourceStore} from '@threadnote/store/resource-store';

const systemLayer = SystemInfo.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(RuntimeEntrypoint, {developmentEntrypoint: 'resource-store-failure-reason.test.ts'}),
      Layer.succeed(ChildEnvironmentPolicy, {
        preserveIntendedChild: environment => ({...environment}),
        sanitizeExternal: environment => ({...environment}),
      }),
    ),
  ),
);
const dependencies = Layer.mergeAll(
  BunServices.layer,
  cryptoLayer,
  systemLayer,
  Layer.succeed(ResourceRecallInvalidation, {expire: () => Effect.void}),
);
const URI = 'threadnote://user/tester/memories/durable/example.md';

it.effect.each([
  ['ENOSPC', 'note', `Resource write failed for ${URI}: no space left on the disk.`],
  ['EROFS', 'note', `Resource write failed for ${URI}: the file system is read-only.`],
  ['EACCES', 'lock', `Resource lock failed for ${URI}: permission denied.`],
  ['EIO', 'note', `Resource write failed for ${URI}.`],
] as const)('a write that fails with %s on the %s file gives the reason', ([code, target, message]) =>
  Effect.gen(function* () {
    const services = yield* Layer.build(dependencies);
    const fs = yield* FileSystem.FileSystem.pipe(Effect.provide(services));
    const home = yield* fs.makeTempDirectoryScoped({prefix: 'store-failure-reason-'});
    const failure = PlatformError.systemError({
      _tag: 'Unknown',
      cause: Object.assign(new Error(code), {code}),
      method: 'open',
      module: 'FileSystem',
    });
    const failing = FileSystem.make({
      ...fs,
      open: (file, options) =>
        target === 'note' && EffectString.endsWith('.tmp')(file) ? Effect.fail(failure) : fs.open(file, options),
      writeFile: (file, data, options) =>
        target === 'lock' && EffectString.endsWith('mutations.lock')(file)
          ? Effect.fail(failure)
          : fs.writeFile(file, data, options),
    });
    const store = yield* ResourceStore.pipe(
      // oxlint-disable-next-line effecttsgo/strict-effect-provide -- This test is the scoped entry point for its store layer.
      Effect.provide(
        ResourceStore.layer.pipe(
          Layer.provide(Layer.succeed(FileSystem.FileSystem, failing)),
          Layer.provide(Layer.succeedContext(services)),
        ),
      ),
    );
    const error = yield* store
      .write({account: 'local', home, user: 'tester'}, URI, 'text', {mode: 'create'})
      .pipe(Effect.flip);
    expect(error.message).toBe(message);
  }).pipe(TestClock.withLive),
);
