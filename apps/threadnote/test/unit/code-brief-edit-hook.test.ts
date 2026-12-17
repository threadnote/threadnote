import {expect, it} from '@effect/vitest';
import {codeBriefEditDelivery, CODE_BRIEF_EDIT_HOOK_MILLISECONDS} from '@threadnote/threadnote/context_brief/edit_hook';
import {withProductionLogging} from '@threadnote/threadnote/effect/production_log';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {Deferred, Effect, Fiber, FileSystem, Path} from 'effect';
import {TestClock} from 'effect/testing';
import * as EffectString from 'effect/String';
import {runCommandEffect} from '@threadnote/platform/command';
import {provideTestLayer} from '../helpers/effect-layer.js';

it.effect('gives up on a slow lookup and records the timeout without file or memory text', () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-edit-hook-'}));
      const home = path.join(root, 'home');
      const repository = path.join(root, 'repository');
      const filePath = path.join(repository, 'private-subject.ts');
      yield* fs.makeDirectory(home);
      yield* fs.writeFileString(path.join(home, 'layout.json'), '{"createdBy":"threadnote","version":2}\n', {
        mode: 0o600,
      });
      yield* fs.makeDirectory(repository);
      yield* fs.writeFileString(filePath, 'export const subject = 1;\n');
      yield* runCommandEffect('git', ['init', '--quiet'], {cwd: repository});
      const config = {
        account: 'local',
        agentContextHome: home,
        agentId: 'threadnote',
        manifestPath: path.join(home, 'seed-manifest.yaml'),
        user: 'tester',
      };
      const started = yield* Deferred.make<void>();
      const hook = yield* withProductionLogging(
        home,
        {component: 'cli', operation: 'code-brief-hook'},
        codeBriefEditDelivery(config, {cwd: repository, filePath, toolName: 'Edit'}, () =>
          Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
        ),
      ).pipe(Effect.forkChild);
      yield* Deferred.await(started);
      yield* TestClock.adjust(CODE_BRIEF_EDIT_HOOK_MILLISECONDS);

      expect(yield* Fiber.join(hook)).toEqual({status: 'timed-out'});
      const log = yield* fs.readFileString(path.join(home, 'logs', 'threadnote.log'));
      const finished: unknown = JSON.parse(EffectString.split('\n')(EffectString.trim(log)).at(-1) ?? '');
      expect(finished).toMatchObject({
        event: 'invocation.finished',
        operation: 'code-brief-hook',
        phaseTimings: [
          {
            durationMilliseconds: CODE_BRIEF_EDIT_HOOK_MILLISECONDS,
            outcome: 'timed-out',
            phase: 'hook.code-brief',
          },
        ],
      });
      expect(log).not.toContain('private-subject');
    }),
  ).pipe(provideTestLayer(ApplicationLayer)),
);
