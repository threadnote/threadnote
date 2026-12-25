import * as BunServices from '@effect/platform-bun/BunServices';
import {it as effectIt} from '@effect/vitest';
import {Effect, FileSystem, Layer, PlatformError} from 'effect';
import {ChildProcessSpawner, make} from 'effect/process/ChildProcessSpawner';
import {expect} from 'vitest';
import {ChildEnvironmentPolicy} from '../../src/child-environment-policy.js';
import {CommandExecutor} from '../../src/command.js';
import {RuntimeEntrypoint} from '../../src/runtime-entrypoint.js';
import {SystemInfo} from '../../src/system.js';

const policy = Layer.succeed(ChildEnvironmentPolicy, {
  preserveIntendedChild: value => value,
  sanitizeExternal: value => value,
});
const base = Layer.mergeAll(
  BunServices.layer,
  policy,
  SystemInfo.layer.pipe(
    Layer.provide(Layer.merge(Layer.succeed(RuntimeEntrypoint, {developmentEntrypoint: import.meta.path}), policy)),
  ),
);

/** Runs a command on a system that has only `files`, and returns the programs that the executor started. */
const started = Effect.fn('test.started')(function* (
  command: string,
  env: NodeJS.ProcessEnv,
  files: readonly string[],
  platform: NodeJS.Platform = 'darwin',
) {
  const programs: string[] = [];
  const fs = yield* FileSystem.FileSystem;
  const system = yield* SystemInfo;
  const executor = yield* Layer.build(CommandExecutor.layer).pipe(
    Effect.provideService(SystemInfo, {...system, platform}),
    Effect.provideService(FileSystem.FileSystem, {
      ...fs,
      stat: file => fs.stat(files.includes(file) ? process.execPath : file === '/folder/git' ? '/' : '/absent'),
      realPath: file => Effect.succeed(file === '/shims/git' ? '/usr/bin/git' : file),
    }),
    Effect.provideService(
      ChildProcessSpawner,
      make(child => {
        if (child._tag === 'StandardCommand') programs.push(child.command);
        return PlatformError.systemError({_tag: 'Unknown', module: 'test', method: 'spawn'});
      }),
    ),
  );
  const error = yield* CommandExecutor.use(commands => commands.execute(command, [], {env})).pipe(
    Effect.provide(executor),
    Effect.flip,
  );
  return {programs, error};
});

const stub = '/usr/bin/git';
const missing = {DEVELOPER_DIR: '/missing', PATH: '/usr/bin'};

effectIt.layer(base)(it => {
  it.effect('does not start the macOS files that only open the installation dialog', () =>
    Effect.gen(function* () {
      const asked = ['/usr/bin/xcode-select'];
      for (const [command, env] of [
        ['git', missing],
        ['git', {PATH: '/empty::/folder:/usr/bin'}],
        ['git', {}],
        ['git', {...missing, PATH: '/shims:/usr/bin'}],
        [stub, missing],
        ['/usr/bin/python3', missing],
      ] as const) {
        const result = yield* started(command, env, [stub, '/shims/git']);
        expect(result.programs).toEqual(asked);
        // Not a timeout: a caller can use a program that is only slow.
        expect(result.error._tag).toBe('CommandSpawnFailed');
        expect(result.error.message).toContain('xcode-select --install');
      }
    }),
  );

  it.effect('starts a working program without another process', () =>
    Effect.gen(function* () {
      const tools = '/Library/Developer/CommandLineTools/usr/bin/git';
      expect((yield* started('git', {PATH: '/usr/bin'}, [stub, tools])).programs).toEqual(['git']);
      expect((yield* started('git', missing, [stub, '/missing/usr/bin/git'])).programs).toEqual(['git']);
      expect((yield* started('git', {...missing, PATH: '/brew:/usr/bin'}, [stub, '/brew/git'])).programs).toEqual([
        'git',
      ]);
      expect((yield* started('/brew/git', missing, [stub])).programs).toEqual(['/brew/git']);
      expect((yield* started('rg', missing, [])).programs).toEqual(['rg']);
      expect((yield* started('git', missing, [stub], 'linux')).programs).toEqual(['git']);
    }),
  );
});
