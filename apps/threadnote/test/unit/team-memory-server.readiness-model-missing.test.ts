import {it as effectIt} from '@effect/vitest';
import {Effect, Ref} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {
  makeTeamMemoryEmbeddingProvisioning,
  TEAM_MEMORY_EMBEDDING_RETRY_INTERVAL_MILLISECONDS,
  type TeamMemoryNotReady,
} from '@threadnote/threadnote/team_memory_server/config';
import {teamMemoryReaderReadiness} from '@threadnote/threadnote/team_memory_server/cli';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {makeTeamMemoryFixture} from '../helpers/team-memory-server.js';

const readyz = (fixture: Effect.Success<ReturnType<typeof makeTeamMemoryFixture>>) =>
  Effect.gen(function* () {
    const response = yield* fixture.request({path: '/readyz', token: null});
    return {body: JSON.parse(response.body) as unknown, status: response.status};
  });

const shareFailure: TeamMemoryNotReady = {detail: 'share docs is not served yet', reason: 'share-not-served'};

describe('team memory server without an embedding model', () => {
  effectIt.effect('keeps the reader and the writer ready with a warning, and keeps the share gate', () =>
    Effect.gen(function* () {
      const {warnings} = yield* makeTeamMemoryEmbeddingProvisioning(Effect.fail('model missing'));

      const reader = yield* makeTeamMemoryFixture({readiness: teamMemoryReaderReadiness(() => true), warnings});
      expect(yield* readyz(reader)).toEqual({
        body: {shares: 2, status: 'ready', warnings: ['embedding-model-unavailable']},
        status: 200,
      });

      const starting = yield* makeTeamMemoryFixture({readiness: teamMemoryReaderReadiness(() => false), warnings});
      expect(yield* readyz(starting)).toEqual({body: {reason: 'reader-starting', status: 'not-ready'}, status: 503});

      // The writer passes the share readiness as it is.
      const writer = yield* makeTeamMemoryFixture({
        readiness: teamMemoryReaderReadiness(() => true),
        warnings,
      });
      expect((yield* readyz(writer)).status).toBe(200);

      const gated = yield* makeTeamMemoryFixture({readiness: Effect.succeed(shareFailure), warnings});
      expect(yield* readyz(gated)).toEqual({body: {reason: 'share-not-served', status: 'not-ready'}, status: 503});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('omits the warnings field when the model is installed', () =>
    Effect.gen(function* () {
      const {warnings} = yield* makeTeamMemoryEmbeddingProvisioning(Effect.void);
      const fixture = yield* makeTeamMemoryFixture({readiness: teamMemoryReaderReadiness(() => true), warnings});
      expect(yield* readyz(fixture)).toEqual({body: {shares: 2, status: 'ready'}, status: 200});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('clears the warning when the first background retry after the interval installs the model', () =>
    Effect.gen(function* () {
      const attempts = yield* Ref.make(0);
      const provision = Effect.gen(function* () {
        const attempt = yield* Ref.updateAndGet(attempts, count => count + 1);
        if (attempt === 1) return yield* Effect.fail('model missing');
      });
      const {warnings} = yield* makeTeamMemoryEmbeddingProvisioning(provision);
      expect(yield* warnings).toEqual(['embedding-model-unavailable']);
      yield* TestClock.adjust(TEAM_MEMORY_EMBEDDING_RETRY_INTERVAL_MILLISECONDS - 1);
      expect(yield* warnings).toEqual(['embedding-model-unavailable']);
      expect(yield* Ref.get(attempts)).toBe(1);
      yield* TestClock.adjust(1);
      expect(yield* warnings).toEqual([]);
      expect(yield* Ref.get(attempts)).toBe(2);
    }),
  );
});
