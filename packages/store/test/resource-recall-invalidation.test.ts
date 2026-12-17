import {cryptoLayer} from '@threadnote/platform/crypto';
import * as BunServices from '@effect/platform-bun/BunServices';
import {it} from '@effect/vitest';
import {Effect, FileSystem, Layer} from 'effect';
import {expect} from 'vitest';
import {TestClock} from 'effect/testing';
import {ChildEnvironmentPolicy} from '@threadnote/platform/child-environment-policy';
import {RuntimeEntrypoint} from '@threadnote/platform/runtime-entrypoint';
import {SystemInfo} from '@threadnote/platform/system';
import {ResourceRecallInvalidation} from '@threadnote/store/resource/recall-invalidation';
import {ResourceStore} from '@threadnote/store/resource-store';

const platformServicesLayer = Layer.merge(BunServices.layer, cryptoLayer);

function provideLayer<Services, E, R>(layer: Layer.Layer<Services, E, R>) {
  return <A, E2, R2>(effect: Effect.Effect<A, E2, R2>) =>
    Effect.scoped(Layer.build(layer).pipe(Effect.flatMap(context => effect.pipe(Effect.provide(context)))));
}

const uri = 'threadnote://resources/retried.md';
const location = {home: '/fixture', account: 'local', user: 'tester'};

const systemLayer = SystemInfo.layer.pipe(
  Layer.provide(
    Layer.mergeAll(
      Layer.succeed(RuntimeEntrypoint, {developmentEntrypoint: 'resource-receipt-test.ts'}),
      Layer.succeed(ChildEnvironmentPolicy, {
        preserveIntendedChild: environment => ({...environment}),
        sanitizeExternal: environment => ({...environment}),
      }),
    ),
  ),
);
const dependencies = Layer.mergeAll(platformServicesLayer, systemLayer);

it.effect('a write retries a failed invalidation in either scope and stays durable when it never succeeds', () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    for (const failureScope of [false, true])
      for (const exhausted of [false, true]) {
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'store-recall-retry-'});
        const actual = {...location, home};
        const attempts = new Map<boolean, number>();
        const store = yield* ResourceStore.pipe(
          provideLayer(
            ResourceStore.layer.pipe(
              Layer.provide(
                Layer.succeed(ResourceRecallInvalidation, {
                  expire: (_home, scope) =>
                    Effect.suspend(() => {
                      const count = (attempts.get(scope) ?? 0) + 1;
                      attempts.set(scope, count);
                      return scope === failureScope && (exhausted || count < 3)
                        ? Effect.fail('marker failure')
                        : Effect.void;
                    }),
                }),
              ),
            ),
          ),
        );
        yield* store.write(actual, uri, 'durable', {mode: 'create'});
        expect(yield* store.read(actual, uri)).toBe('durable');
        expect(attempts.get(failureScope)).toBe(3);
        expect(attempts.get(!failureScope)).toBe(1);
      }
  }).pipe(TestClock.withLive, provideLayer(dependencies)),
);
