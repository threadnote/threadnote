import {it as effectIt} from '@effect/vitest';
import {Effect, Path} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {parseTeamMemoryServerConfig} from '@threadnote/threadnote/team_memory_server/config';
import {makeTeamMemoryWriteRateLimiter} from '@threadnote/threadnote/team_memory_server/write_rate';
import {provideTestLayer} from '../helpers/effect-layer.js';

describe('team memory write rate', () => {
  effectIt.effect('refills at the configured rate up to the burst and names the wait for the next token', () =>
    Effect.gen(function* () {
      // One token every 20 seconds.
      const limiter = makeTeamMemoryWriteRateLimiter({durableWriteBurst: 2, durableWritesPerMinute: 3});
      const docs = Effect.map(limiter.take('docs'), token => (token._tag === 'taken' ? 'taken' : token.retryAfterMs));
      expect([yield* docs, yield* docs, yield* docs]).toEqual(['taken', 'taken', 20_000]);
      expect((yield* limiter.take('mobile'))._tag).toBe('taken');
      yield* TestClock.adjust('7001 millis');
      expect(yield* docs).toBe(12_999);
      yield* TestClock.adjust('12998 millis');
      expect(yield* docs).toBe(1);
      yield* TestClock.adjust('1 millis');
      expect([yield* docs, yield* docs]).toEqual(['taken', 20_000]);
      // A long quiet time fills the bucket to the burst, not above it.
      yield* TestClock.adjust('1 hour');
      expect([yield* docs, yield* docs, yield* docs]).toEqual(['taken', 'taken', 20_000]);
    }),
  );

  effectIt.effect('a released token is free again at once and never raises the bucket above the burst', () =>
    Effect.gen(function* () {
      const limiter = makeTeamMemoryWriteRateLimiter({durableWriteBurst: 1, durableWritesPerMinute: 60});
      const taken = yield* limiter.take('docs');
      if (taken._tag !== 'taken') return yield* Effect.die(new Error('The full bucket gave no token.'));
      expect((yield* limiter.take('docs'))._tag).toBe('empty');
      yield* taken.release;
      const again = yield* limiter.take('docs');
      if (again._tag !== 'taken') return yield* Effect.die(new Error('The released token was not free.'));
      // The bucket is full again before the release.
      yield* TestClock.adjust('1 minute');
      yield* again.release;
      expect((yield* limiter.take('docs'))._tag).toBe('taken');
      expect(yield* limiter.take('docs')).toEqual({_tag: 'empty', retryAfterMs: 1000});
    }),
  );

  effectIt.effect('the config defaults to 60 writes per minute with a burst of 120 and rejects a value below 1', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const parse = (limits: Readonly<Record<string, number>>) =>
        parseTeamMemoryServerConfig(
          JSON.stringify({bearerTokenFile: 'token', limits, shares: [{id: 'docs'}], version: 1}),
          '/config',
          path,
        );
      expect((yield* parse({})).limits).toMatchObject({durableWriteBurst: 120, durableWritesPerMinute: 60});
      expect((yield* parse({durableWriteBurst: 1, durableWritesPerMinute: 1})).limits).toMatchObject({
        durableWriteBurst: 1,
        durableWritesPerMinute: 1,
      });
      for (const key of ['durableWriteBurst', 'durableWritesPerMinute'])
        for (const value of [0, -1, 1.5])
          expect((yield* Effect.flip(parse({[key]: value}))).message, `${key} ${value}`).toContain(key);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
