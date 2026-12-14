import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Console, Effect, Path} from 'effect';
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
      ).toContain('duplicate bearer token label portal');
      const duplicateFile = yield* message({
        bearerTokens: [
          {label: 'user-portal', tokenFile: 'token'},
          {label: 'common-portal', tokenFile: './token'},
        ],
        shares: baseShares,
      });
      expect(duplicateFile).toContain('bearer tokens user-portal and common-portal');
      expect(duplicateFile).not.toContain('/config/token');
      const badLabel = yield* message({bearerTokens: [{label: 'Bad_Label', tokenFile: 'token'}], shares: baseShares});
      expect(badLabel).toContain('bearer token 1');
      expect(badLabel).toContain('Bad_Label');
      expect(badLabel).toContain('^[a-z0-9][a-z0-9-]{0,31}$');
      expect(yield* message({bearerTokenFile: 'token', shares: [{id: 'docs'}, {id: 'docs'}]})).toContain(
        'duplicate share id docs',
      );
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('warns about an unknown share key and an unknown token key', () =>
    Effect.gen(function* () {
      const lines: string[] = [];
      const console = yield* Console.Console;
      const parsed = yield* parse({
        bearerTokens: [{label: 'portal', tokenFile: 'token', write: false}],
        remoteWrite: true,
        shares: [{id: 'docs', remoteWrite: true}],
      }).pipe(
        Effect.provideService(Console.Console, {
          ...console,
          error: (...args) => lines.push(EffectArray.join(args, ' ')),
        }),
      );
      expect(parsed.shares).toEqual([{id: 'docs', remoteWrites: false}]);
      expect(parsed.bearerTokens?.[0]).toMatchObject({label: 'portal', writes: true});
      const text = EffectArray.join(lines, '\n');
      expect(text).toContain('share docs has unknown key remoteWrite');
      expect(text).toContain('bearer token portal has unknown key write');
      expect(text).toContain('config has unknown key remoteWrite');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
