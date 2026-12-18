import {expect, it} from '@effect/vitest';
import {
  CODE_BRIEF_EDIT_HOOK_MILLISECONDS,
  withinCodeBriefEditHookLimit,
} from '@threadnote/threadnote/context_brief/edit_hook';
import {withProductionLogging} from '@threadnote/threadnote/effect/production_log';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {Deferred, Effect, Fiber, FileSystem, Path} from 'effect';
import {TestClock} from 'effect/testing';
import * as EffectString from 'effect/String';
import {provideTestLayer} from '../helpers/effect-layer.js';

it.effect('gives up on a slow lookup and records the timeout in the production log', () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-edit-hook-'});
      yield* fs.writeFileString(path.join(home, 'layout.json'), '{"createdBy":"threadnote","version":2}\n', {
        mode: 0o600,
      });
      const started = yield* Deferred.make<void>();
      const hook = yield* withProductionLogging(
        home,
        {component: 'cli', operation: 'code-brief-hook'},
        withinCodeBriefEditHookLimit(Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never))),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust(CODE_BRIEF_EDIT_HOOK_MILLISECONDS);

      expect(yield* Fiber.join(hook)).toEqual({status: 'timed-out'});
      const log = yield* fs.readFileString(path.join(home, 'logs', 'threadnote.log'));
      const finished: unknown = JSON.parse(EffectString.split('\n')(EffectString.trim(log)).at(-1) ?? '');
      expect(finished).toMatchObject({
        event: 'invocation.finished',
        phaseTimings: [
          {durationMilliseconds: CODE_BRIEF_EDIT_HOOK_MILLISECONDS, outcome: 'timed-out', phase: 'hook.code-brief'},
        ],
      });
    }),
  ).pipe(provideTestLayer(ApplicationLayer)),
);
