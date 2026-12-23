import {mkdtemp, readFile, rm} from '@threadnote/testing/node-fs-promises';
import {tmpdir} from '@threadnote/testing/node-os';
import {join} from '@threadnote/testing/node-path';
import {it as effectIt} from '@effect/vitest';
import {Cause, Effect, Exit} from 'effect';
import {describe, expect, it} from 'vitest';
import {TestClock} from 'effect/testing';
import {fromPromiseInterruptibleAwaiting} from '@threadnote/platform/errors';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const repoRoot = new URL('../../../..', import.meta.url).pathname;
const awaitedCancellationFixture = `
  import * as BunRuntime from '@effect/platform-bun/BunRuntime';
  import {Effect} from 'effect';
  import {fromPromiseInterruptibleAwaiting} from '@threadnote/platform/errors';
  const markerPath = process.env.THREADNOTE_TEST_MARKER_PATH;
  if (!markerPath) throw new Error('Missing marker path.');
  const {appendFileSync} = process.getBuiltinModule('fs');
  const initialSignalListeners = process.listenerCount('SIGTERM');
  const program = Effect.acquireUseRelease(
    Effect.void,
    () => fromPromiseInterruptibleAwaiting(
      signal => new Promise(resolve => {
        const drain = () => setTimeout(() => {
          appendFileSync(markerPath, 'drain-complete\\n');
          resolve();
        }, 100);
        signal.addEventListener('abort', drain, {once: true});
        const announceReady = () => {
          if (process.listenerCount('SIGTERM') <= initialSignalListeners) {
            setTimeout(announceReady, 1);
            return;
          }
          process.stdout.write('ready\\n');
        };
        setTimeout(announceReady, 0);
        if (signal.aborted) drain();
      }),
      cause => cause,
    ),
    () => Effect.sync(() => appendFileSync(markerPath, 'release-complete\\n')),
  );
  BunRuntime.runMain(program, {disableErrorReporting: true});
`;

describe('interruptible promise boundary', () => {
  effectIt.effect('turns a throwing rejection mapper into a prompt defect', () =>
    TestClock.withLive(
      Effect.gen(function* () {
        const mapperDefect = new Error('mapper defect');
        const exit = yield* Effect.exit(
          fromPromiseInterruptibleAwaiting(
            () => Promise.reject(new Error('operation failed')),
            () => {
              throw mapperDefect;
            },
          ).pipe(Effect.timeout('1 second')),
        );
        expect(Exit.isFailure(exit)).toBe(true);
        expect(Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined).toBe(mapperDefect);
      }),
    ),
  );

  it('awaits delayed operation drain before releasing after SIGTERM', async () => {
    const temporaryRoot = await mkdtemp(join(tmpdir(), 'threadnote-interruptible-promise-'));
    const markerPath = join(temporaryRoot, 'shutdown-order.txt');
    const child = Bun.spawn({
      cmd: [process.execPath, '--eval', awaitedCancellationFixture],
      cwd: repoRoot,
      env: {...process.env, THREADNOTE_TEST_MARKER_PATH: markerPath},
      stderr: 'ignore',
      stdout: 'pipe',
    });
    const stdout = captureOutput(child.stdout);
    try {
      await stdout.waitFor('ready');
      child.kill('SIGTERM');
      expect(await child.exited).not.toBe(0);
      expect(await readFile(markerPath, 'utf8')).toBe('drain-complete\nrelease-complete\n');
    } finally {
      if (child.exitCode === null) child.kill('SIGKILL');
      await child.exited;
      await stdout.completed;
      await rm(temporaryRoot, {force: true, recursive: true});
    }
  });
});

function captureOutput(stream: ReadableStream<Uint8Array>): {
  readonly completed: Promise<string>;
  readonly waitFor: (expected: string) => Promise<void>;
} {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let output = '';
  const observers = new Set<() => void>();
  const completed = (async () => {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      output += decoder.decode(chunk.value, {stream: true});
      for (const observe of observers) observe();
    }
    output += decoder.decode();
    for (const observe of observers) observe();
    return output;
  })();
  return {
    completed,
    waitFor: expected =>
      new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => finish(() => reject(new Error(`Child did not emit ${expected}.`))), 5_000);
        const observe = () => {
          if (Effect2.pipe(output, EffectString.includes(expected))) finish(resolve);
        };
        const finish = (settle: () => void) => {
          clearTimeout(timeout);
          observers.delete(observe);
          settle();
        };
        observers.add(observe);
        observe();
        void completed.then(() => finish(() => reject(new Error(`Child exited before emitting ${expected}.`))), reject);
      }),
  };
}
