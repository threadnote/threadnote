import {Console, Effect, Path} from 'effect';
import {captureConsole} from '../effect/console.js';
import {SystemInfo} from '@threadnote/platform/system';
import {boundSessionStartOutput, readHookPayload, runSessionStartHook} from '../hooks.js';
import type {HookRunnerOptions} from '../types.js';
import type {RuntimeConfig} from '@threadnote/workspace/config';

export const runCursorHook = Effect.fn('hooks.runCursor')(function* (
  config: RuntimeConfig,
  options: HookRunnerOptions = {},
) {
  yield* runCursorHookWith(readHookPayload(), runSessionStartHook(config, options));
});

/** User hooks run in ~/.cursor, so scope must come from the provider payload. */
export const runCursorHookWith = Effect.fn('hooks.runCursorWith')(function* <E, R, PE, PR>(
  readPayload: Effect.Effect<{readonly workspaceRoots?: readonly string[]} | undefined, PE, PR>,
  action: Effect.Effect<void, E, R>,
) {
  const response = yield* Effect.gen(function* () {
    const payload = yield* readPayload;
    const path = yield* Path.Path;
    const cwd = payload?.workspaceRoots?.[0];
    if (!cwd || !path.isAbsolute(cwd)) return {};
    const system = yield* SystemInfo;
    const scopedSystem = SystemInfo.of({
      ...system,
      currentDirectory: () => cwd,
      environment: () => ({...system.environment(), THREADNOTE_CALLER_CWD: cwd}),
    });
    const captured = yield* captureConsole(action.pipe(Effect.provideService(SystemInfo, scopedSystem)));
    return captured.output ? {additional_context: boundSessionStartOutput(captured.output)} : {};
  }).pipe(
    Effect.timeoutOrElse({duration: '12 seconds', orElse: () => Effect.succeed({})}),
    Effect.orElseSucceed(() => ({})),
  );
  yield* Console.log(JSON.stringify(response));
});
