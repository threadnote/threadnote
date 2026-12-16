import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Console, Effect, FileSystem} from 'effect';
import {describe, expect} from 'vitest';
import {SystemInfo} from '@threadnote/platform/system';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {cliEffect} from '@threadnote/threadnote/threadnote';
import {provideTestLayer} from '../helpers/effect-layer.js';

const UNTOUCHED = -1;

describe('requested help with an unknown subcommand', () => {
  const cases = [
    {
      name: 'nested unknown subcommand',
      args: ['workflow-automation', 'task-action', 'deliver', '--help'],
      error: ['deliver', 'task-action'],
    },
    {name: 'top-level unknown subcommand', args: ['no-such-command', '-h'], error: ['no-such-command']},
    {name: 'valid group', args: ['workflow-automation', 'task-action', '--help']},
    {name: 'valid leaf', args: ['workflow-automation', 'task-action', 'work', '--help']},
    {name: 'leaf with a positional argument', args: ['recall', 'foo', '--help']},
    {name: 'flag value before the command', args: ['--home', '{home}', 'graph', '--help']},
  ] as const;

  for (const {name, args, ...expected} of cases) {
    effectIt.effect(name, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const system = yield* SystemInfo;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-cli-unknown-help-'});
        const out: string[] = [];
        const errors: string[] = [];
        let exitCode = UNTOUCHED;
        const join = (values: readonly unknown[]) => EffectArray.join(EffectArray.map(values, String), ' ');
        yield* captureConsole(
          Console.consoleWith(parent =>
            cliEffect(EffectArray.map(args, argument => (argument === '{home}' ? home : argument))).pipe(
              Effect.provideService(Console.Console, {
                ...parent,
                error: (...values: readonly unknown[]) => void errors.push(join(values)),
                log: (...values: readonly unknown[]) => void out.push(join(values)),
              }),
              Effect.provideService(
                SystemInfo,
                SystemInfo.of({
                  ...system,
                  environment: () => ({THREADNOTE_HOME: home, THREADNOTE_USER: 'test', NO_COLOR: '1'}),
                  setExitCode: code => {
                    exitCode = code;
                  },
                }),
              ),
            ),
          ),
        );
        expect(EffectArray.join(out, '\n')).toContain('USAGE');
        if ('error' in expected) {
          expect(exitCode).toBeGreaterThan(0);
          for (const word of expected.error) expect(EffectArray.join(errors, '\n')).toContain(word);
        } else {
          expect(exitCode).toBe(UNTOUCHED);
          expect(errors).toEqual([]);
        }
      }).pipe(provideTestLayer(ApplicationLayer)),
    );
  }
});
