import {it as effectIt} from '@effect/vitest';
import {Effect, Path} from 'effect';
import {describe, expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {
  parseTeamMemoryServerConfig,
  TEAM_MEMORY_LEGACY_TOKEN_LABEL,
} from '@threadnote/threadnote/team_memory_server/config';
import {provideTestLayer} from '../helpers/effect-layer.js';

const baseShares = [{id: 'docs'}, {id: 'threadnote', remoteWrites: true}];

describe('team memory server config', () => {
  const parse = (value: Readonly<Record<string, unknown>>) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      return yield* parseTeamMemoryServerConfig(JSON.stringify({version: 1, ...value}), '/config', path);
    });

  effectIt.effect('accepts remoteWrites, bearerTokens, and a legacy bearerTokenFile', () =>
    Effect.gen(function* () {
      const parsed = yield* parse({
        bearerTokens: [
          {label: 'user-portal', tokenFile: 'portal'},
          {label: 'common-portal', tokenFile: 'common', writes: false},
        ],
        shares: baseShares,
      });
      expect(parsed.bearerTokens).toEqual([
        {label: 'user-portal', tokenFile: '/config/portal', writes: true},
        {label: 'common-portal', tokenFile: '/config/common', writes: false},
      ]);
      expect(parsed.shares).toEqual([
        {id: 'docs', remoteWrites: false},
        {id: 'threadnote', remoteWrites: true},
      ]);

      const legacy = yield* parse({bearerTokenFile: 'token', shares: [{id: 'docs', remoteWrites: true}]});
      expect(legacy.bearerTokens).toEqual([
        {label: TEAM_MEMORY_LEGACY_TOKEN_LABEL, tokenFile: '/config/token', writes: true},
      ]);
      expect(legacy.shares).toEqual([{id: 'docs', remoteWrites: true}]);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('rejects both token keys, a duplicate label, a duplicate token file, and a bad label', () =>
    Effect.gen(function* () {
      const message = (value: Readonly<Record<string, unknown>>) =>
        parse(value).pipe(
          Effect.flip,
          Effect.map(error => error.message),
        );
      expect(
        yield* message({
          bearerTokenFile: 'token',
          bearerTokens: [{label: 'portal', tokenFile: 'other'}],
          shares: baseShares,
        }),
      ).toContain('not both');
      expect(
        yield* message({
          bearerTokens: [
            {label: 'portal', tokenFile: 'a'},
            {label: 'portal', tokenFile: 'b'},
          ],
          shares: baseShares,
        }),
      ).toContain('duplicate bearer token label');
      expect(
        yield* message({
          bearerTokens: [
            {label: 'user-portal', tokenFile: 'token'},
            {label: 'common-portal', tokenFile: './token'},
          ],
          shares: baseShares,
        }),
      ).toContain('duplicate bearer token file');
      expect(yield* message({bearerTokens: [{label: 'Bad_Label', tokenFile: 'token'}], shares: baseShares})).toContain(
        '^[a-z0-9][a-z0-9-]{0,31}$',
      );
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
