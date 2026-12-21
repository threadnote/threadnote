import {expect, it} from '@effect/vitest';
import {
  CODE_BRIEF_EDIT_HOOK_MILLISECONDS,
  deliverCodeBriefEdit,
  withinCodeBriefEditHookLimit,
} from '@threadnote/threadnote/context_brief/edit_hook';
import {withProductionLogging} from '@threadnote/threadnote/effect/production_log';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {Array as EffectArray, Deferred, Effect, Fiber, FileSystem, Path} from 'effect';
import {TestClock} from 'effect/testing';
import * as EffectRecord from 'effect/Record';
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

const reverted = ['Recent reverts (untrusted evidence):', '- abc 2026-01-01 Revert "feat: fence"'];
const lookups = {
  'no cited memory': [Effect.succeed({status: 'no-current-link'} as const), 'no-current-link'],
  'a failed memory lookup': [Effect.fail('unavailable'), 'lookup-unavailable'],
  'a memory lookup timeout': [Effect.never, 'timed-out'],
} as const;

for (const [name, [memory, status]] of EffectRecord.toEntries(lookups)) {
  it.effect(`shows reverts with ${name}, and no text without reverts`, () =>
    Effect.gen(function* () {
      for (const lines of [reverted, []]) {
        const read = yield* Deferred.make<void>();
        const history = Effect.succeed(lines).pipe(Effect.tap(() => Deferred.succeed(read, undefined)));
        const delivery = yield* deliverCodeBriefEdit(Effect.succeed({history, memory})).pipe(Effect.forkChild);
        yield* Deferred.await(read);
        yield* TestClock.adjust(CODE_BRIEF_EDIT_HOOK_MILLISECONDS);
        expect(yield* Fiber.join(delivery)).toEqual({
          context: lines.length === 0 ? undefined : EffectArray.join(lines, '\n'),
          status,
        });
      }
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
}
