import {it as effectIt} from '@effect/vitest';
import {CommandExecutor} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import {Effect} from 'effect';
import {expect} from 'vitest';
import {protectHookGit, turnOffConfiguredGitHooks} from '../../src/hook_git.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {TestSystemInfoLayer} from '../helpers/system-layer.js';

/** The Git environment after the listing in the process directory and then in the payload directory. */
const environmentAfter = (first: {exitCode: number; stdout: string}) =>
  Effect.gen(function* () {
    const environment: Record<string, string | undefined> = {};
    const system = SystemInfo.of({
      ...(yield* SystemInfo),
      currentDirectory: () => '/process',
      environment: () => environment,
      setEnvironmentVariable: (name, value) => {
        environment[name] = value;
      },
    });
    const git = CommandExecutor.of({
      execute: (_, __, options) =>
        Effect.succeed({
          stderr: '',
          ...(options?.cwd === '/process' ? first : {exitCode: 0, stdout: 'hook.b.c.command\0hook.b.c.event\0'}),
        }),
      executeStreaming: () => Effect.die('unexpected command'),
    });
    yield* protectHookGit.pipe(
      Effect.andThen(turnOffConfiguredGitHooks('/payload')),
      Effect.provideService(CommandExecutor, git),
      Effect.provideService(SystemInfo, system),
    );
    return environment;
  }).pipe(provideTestLayer(TestSystemInfoLayer));

effectIt.effect('keeps the Git settings of both directories', () =>
  Effect.gen(function* () {
    expect(yield* environmentAfter({exitCode: 0, stdout: 'hook.a.command\0'})).toEqual({
      GIT_CONFIG_COUNT: '4',
      GIT_CONFIG_KEY_0: 'core.fsmonitor',
      GIT_CONFIG_VALUE_0: 'false',
      GIT_CONFIG_KEY_1: 'core.hooksPath',
      GIT_CONFIG_VALUE_1: '/dev/null',
      GIT_CONFIG_KEY_2: 'hook.a.enabled',
      GIT_CONFIG_VALUE_2: 'false',
      GIT_CONFIG_KEY_3: 'hook.b.c.enabled',
      GIT_CONFIG_VALUE_3: 'false',
    });
    // Exit code 1 means that the first directory has no configured hook.
    expect(yield* environmentAfter({exitCode: 1, stdout: ''})).toMatchObject({GIT_CONFIG_COUNT: '3'});
  }),
);

effectIt.effect('keeps Git off after one listing failed', () =>
  Effect.gen(function* () {
    expect(yield* environmentAfter({exitCode: 128, stdout: ''})).toMatchObject({
      GIT_CONFIG_COUNT: 'invalid',
      GIT_CONFIG_KEY_0: 'core.fsmonitor',
      GIT_CONFIG_KEY_1: 'core.hooksPath',
    });
  }),
);
