import {expect, it} from '@effect/vitest';
import {
  CODE_BRIEF_EDIT_HOOK_MILLISECONDS,
  codeBriefEditDelivery,
  withinCodeBriefEditHookLimit,
} from '@threadnote/threadnote/context_brief/edit_hook';
import {withProductionLogging} from '@threadnote/threadnote/effect/production_log';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import type {compileContextBrief} from '@threadnote/threadnote/context_brief/index';
import {getRuntimeConfig} from '@threadnote/threadnote/runtime';
import {execFileSync} from '@threadnote/testing/node-child-process';
import {Deferred, Effect, Fiber, FileSystem, Path} from 'effect';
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

const lookups = {
  'no cited memory': [
    () => Effect.succeed({structuredContent: {activeHandoffs: [], coverage: {memory: {}}, durableDecisions: []}}),
    'no-current-link',
  ],
  'a failed memory lookup': [() => Effect.fail('unavailable'), 'lookup-unavailable'],
  'a memory lookup timeout': [() => Effect.never, 'timed-out'],
} as const;

for (const [name, [lookup, status]] of EffectRecord.toEntries(lookups)) {
  it.effect(
    `shows reverts with ${name}, and no text without reverts`,
    () =>
      TestClock.withLive(
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-edit-reverts-'});
            const home = path.join(root, 'home');
            const cwd = path.join(root, 'repository');
            yield* fs.makeDirectory(cwd, {recursive: true});
            yield* fs.makeDirectory(home, {recursive: true});
            yield* fs.writeFileString(path.join(home, 'layout.json'), '{"createdBy":"threadnote","version":2}\n', {
              mode: 0o600,
            });
            const git = (...args: string[]) =>
              execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.test', ...args], {cwd});
            git('init', '--quiet');
            for (const [file, message] of [
              ['plain.ts', 'feat: plain'],
              ['subject.ts', 'Revert "feat: fence"'],
            ]) {
              yield* fs.writeFileString(path.join(cwd, file), 'export {};\n');
              git('add', '.');
              git('commit', '--quiet', '-m', message);
            }
            const config = yield* getRuntimeConfig({home});
            const deliver = (filePath: string) =>
              codeBriefEditDelivery(
                config,
                {cwd, filePath, toolName: 'Edit'},
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The stubs give only the fields that the hook reads.
                lookup as unknown as typeof compileContextBrief,
              );

            const reverted = yield* deliver('subject.ts');
            expect(reverted.status).toBe(status);
            expect(reverted.context).toContain('untrusted evidence');
            expect(reverted.context).toContain('Revert "feat: fence"');
            if (status === 'no-current-link') expect((yield* deliver('plain.ts')).context).toBeUndefined();
          }),
        ),
      ).pipe(provideTestLayer(ApplicationLayer)),
    30_000,
  );
}
