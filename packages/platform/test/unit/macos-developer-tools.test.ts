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

interface EarlierStart {
  readonly env: NodeJS.ProcessEnv;
  readonly files: readonly string[];
}

/**
 * Runs a command on a system that has only `files`, and returns the programs that the executor started and the number
 * of its file checks. An earlier start uses the same executor and is not counted.
 */
const started = Effect.fn('test.started')(function* (
  command: string,
  env: NodeJS.ProcessEnv,
  files: readonly string[],
  platform: NodeJS.Platform = 'darwin',
  earlier?: EarlierStart,
) {
  let programs: string[] = [];
  let checks = 0;
  let present = earlier?.files ?? files;
  const fs = yield* FileSystem.FileSystem;
  const system = yield* SystemInfo;
  const executor = yield* Layer.build(CommandExecutor.layer).pipe(
    Effect.provideService(SystemInfo, {...system, platform}),
    Effect.provideService(FileSystem.FileSystem, {
      ...fs,
      stat: file =>
        Effect.suspend(() => {
          checks++;
          return fs.stat(present.includes(file) ? process.execPath : file === '/folder/git' ? '/' : '/absent');
        }),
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
  const start = (environment: NodeJS.ProcessEnv) =>
    CommandExecutor.use(commands => commands.execute(command, [], {env: environment})).pipe(
      Effect.provide(executor),
      Effect.flip,
    );
  if (earlier !== undefined) {
    yield* start(earlier.env);
    programs = [];
    checks = 0;
    present = files;
  }
  const error = yield* start(env);
  return {programs, error, checks};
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

  it.effect('remembers only that the tools are installed, for one DEVELOPER_DIR', () =>
    Effect.gen(function* () {
      const env = {PATH: '/usr/bin'};
      const tools = '/Library/Developer/CommandLineTools/usr/bin/git';
      const after = (
        next: NodeJS.ProcessEnv,
        files: readonly string[],
        earlierEnv: NodeJS.ProcessEnv,
        earlierFiles: readonly string[],
      ) => started('git', next, files, 'darwin', {env: earlierEnv, files: earlierFiles});
      const second = yield* after(env, [stub, tools], env, [stub, tools]);
      expect([second.programs, second.checks]).toEqual([['git'], 0]);
      const installedLater = yield* after(env, [stub, tools], env, [stub]);
      expect(installedLater.programs).toEqual(['git']);
      const otherFolder = yield* after(missing, [stub, tools], env, [stub, tools]);
      expect(otherFolder.programs).toEqual(['/usr/bin/xcode-select']);
      const brew = {...missing, PATH: '/brew:/usr/bin'};
      const brewRemoved = yield* after(brew, [stub], brew, [stub, '/brew/git']);
      expect(brewRemoved.programs).toEqual(['/usr/bin/xcode-select']);
    }),
  );
});
