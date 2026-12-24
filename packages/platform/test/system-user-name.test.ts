import {it as effectIt} from '@effect/vitest';
import {ConfigProvider, Context, Effect, Layer} from 'effect';
import * as EffectString from 'effect/String';
import {describe, expect} from 'vitest';
import {ChildEnvironmentPolicy} from '../src/child-environment-policy.js';
import {RuntimeEntrypoint} from '../src/runtime-entrypoint.js';
import {SystemInfo} from '../src/system.js';

const userName = (environment: Readonly<Record<string, string>>) =>
  Layer.build(
    SystemInfo.layer.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(RuntimeEntrypoint, {developmentEntrypoint: import.meta.path}),
          Layer.succeed(ChildEnvironmentPolicy, {
            preserveIntendedChild: value => value,
            sanitizeExternal: value => value,
          }),
          Layer.succeed(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(environment)),
        ),
      ),
    ),
  ).pipe(Effect.map(services => Context.get(services, SystemInfo).userName));

describe('system user name', () => {
  effectIt.effect('uses the first name of the environment', () =>
    Effect.gen(function* () {
      expect(yield* userName({USER: 'alice', USERNAME: 'bob', LOGNAME: 'carol'})).toBe('alice');
      expect(yield* userName({USER: '', LOGNAME: 'carol'})).toBe('carol');
    }),
  );

  effectIt.effect.skipIf(process.platform === 'win32')('asks the operating system when the environment has none', () =>
    Effect.gen(function* () {
      const login = EffectString.trim(Bun.spawnSync({cmd: ['/usr/bin/id', '-un']}).stdout.toString());
      expect(login).not.toBe('');
      expect(yield* userName({})).toBe(login);
    }),
  );
});
