import {it as effectIt} from '@effect/vitest';
import {CommandExecutor, runCommandEffect} from '@threadnote/platform/command';
import {SystemInfo} from '@threadnote/platform/system';
import {Effect} from 'effect';
import {expect} from 'vitest';
import {protectHookGit, turnOffConfiguredGitHooks, withUserGitEnvironment} from '../../src/hook_git.js';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {TestSystemInfoLayer} from '../helpers/system-layer.js';

/** The Git environment after the listing in the process directory and then in the payload directory. */
const environmentAfter = (
  first: {exitCode: number; stdout: string},
  user: Readonly<Record<string, string>> = {},
  later: Effect.Effect<unknown, unknown, CommandExecutor | SystemInfo> = Effect.void,
  seen: (NodeJS.ProcessEnv | undefined)[] = [],
) =>
  Effect.gen(function* () {
    const environment: Record<string, string | undefined> = {...user};
    const system = SystemInfo.of({
      ...(yield* SystemInfo),
      currentDirectory: () => '/process',
      environment: () => environment,
      setEnvironmentVariable: (name, value) => {
        environment[name] = value;
      },
    });
    const git = CommandExecutor.of({
      execute: (_, __, options) => {
        seen.push(options?.env);
        return Effect.succeed({
          stderr: '',
          ...(options?.cwd === '/process' ? first : {exitCode: 0, stdout: 'hook.b.c.command\0hook.b.c.event\0'}),
        });
      },
      executeStreaming: () => Effect.die('unexpected command'),
    });
    yield* protectHookGit.pipe(
      Effect.andThen(turnOffConfiguredGitHooks('/payload')),
      Effect.andThen(later),
      Effect.provideService(CommandExecutor, git),
      Effect.provideService(SystemInfo, system),
    );
    return environment;
  }).pipe(provideTestLayer(TestSystemInfoLayer));

effectIt.effect('keeps the Git settings of both directories', () =>
  Effect.gen(function* () {
    expect(yield* environmentAfter({exitCode: 0, stdout: 'hook.a.command\0hook..command\0hook.jobs\0'})).toEqual({
      GIT_ALLOW_PROTOCOL: '',
      GIT_NO_LAZY_FETCH: '1',
      THREADNOTE_HOOK_USER_GIT_ENVIRONMENT: '{}',
      GIT_CONFIG_COUNT: '5',
      GIT_CONFIG_KEY_0: 'core.fsmonitor',
      GIT_CONFIG_VALUE_0: 'false',
      GIT_CONFIG_KEY_1: 'core.hooksPath',
      GIT_CONFIG_VALUE_1: '/dev/null',
      GIT_CONFIG_KEY_2: 'hook.a.enabled',
      GIT_CONFIG_VALUE_2: 'false',
      GIT_CONFIG_KEY_3: 'hook..enabled',
      GIT_CONFIG_VALUE_3: 'false',
      GIT_CONFIG_KEY_4: 'hook.b.c.enabled',
      GIT_CONFIG_VALUE_4: 'false',
    });
    // Exit code 1 means that the first directory has no configured hook.
    expect(yield* environmentAfter({exitCode: 1, stdout: ''})).toMatchObject({GIT_CONFIG_COUNT: '3'});
  }),
);

effectIt.effect('keeps Git off after one listing failed', () =>
  Effect.gen(function* () {
    for (const first of [
      {exitCode: 128, stdout: ''},
      // The name of this hook is not UTF-8, so its real bytes are not known.
      {exitCode: 0, stdout: 'hook.a.command\0hook.\uFFFD.command\0'},
      {exitCode: 0, stdout: 'other.a.command\0'},
    ])
      expect(yield* environmentAfter(first)).toMatchObject({
        GIT_CONFIG_COUNT: 'invalid',
        GIT_CONFIG_KEY_0: 'core.fsmonitor',
        GIT_CONFIG_KEY_1: 'core.hooksPath',
      });
  }),
);

effectIt.effect('gives the Git variables of the user back to the sync of shared repositories', () =>
  Effect.gen(function* () {
    const set: Readonly<Record<string, string>> = {GIT_ALLOW_PROTOCOL: 'https:ssh', GIT_CONFIG_COUNT: '1'};
    for (const variables of [set, {}]) {
      const seen: (NodeJS.ProcessEnv | undefined)[] = [];
      const sync = withUserGitEnvironment(runCommandEffect('git', ['fetch']));
      // A hook that starts in the environment of another hook keeps the first values.
      const environment = yield* environmentAfter(
        {exitCode: 128, stdout: ''},
        variables,
        Effect.andThen(protectHookGit, sync),
        seen,
      );
      for (const name of ['GIT_ALLOW_PROTOCOL', 'GIT_NO_LAZY_FETCH', 'GIT_CONFIG_COUNT'])
        expect([name, seen.at(-1)?.[name]]).toEqual([name, variables[name]]);
      expect(environment).toMatchObject({GIT_ALLOW_PROTOCOL: '', GIT_CONFIG_COUNT: 'invalid'});
    }
  }),
);
