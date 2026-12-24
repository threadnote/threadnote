import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Console, Effect, Path} from 'effect';
import {describe, expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {
  parseTeamMemoryServerConfig,
  TEAM_MEMORY_LEGACY_TOKEN_LABEL,
  type TeamMemoryConfigParseOptions,
} from '@threadnote/threadnote/team_memory_server/config';
import {provideTestLayer} from '../helpers/effect-layer.js';

const baseShares = [
  {id: 'docs', remoteProposals: true},
  {id: 'threadnote', remoteWrites: true},
];

describe('team memory server config', () => {
  const parse = (value: Readonly<Record<string, unknown>>) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      return yield* parseTeamMemoryServerConfig(JSON.stringify({version: 1, ...value}), '/config', path);
    });

  effectIt.effect('accepts remoteWrites, remoteProposals, bearerTokens, and a legacy bearerTokenFile', () =>
    Effect.gen(function* () {
      const parsed = yield* parse({
        bearerTokens: [
          {label: 'user-portal', tokenFile: 'portal'},
          {label: 'common-portal', tokenFile: 'common', writes: false},
          {label: 'review-portal', tokenFile: 'review', writes: 'propose'},
        ],
        shares: baseShares,
      });
      expect(parsed.bearerTokens).toEqual([
        {label: 'user-portal', tokenFile: '/config/portal', writes: true},
        {label: 'common-portal', tokenFile: '/config/common', writes: false},
        {label: 'review-portal', tokenFile: '/config/review', writes: 'propose'},
      ]);
      expect(parsed.shares).toEqual([
        {id: 'docs', remoteProposals: true, remoteWrites: false},
        {id: 'threadnote', remoteProposals: false, remoteWrites: true},
      ]);

      const legacy = yield* parse({bearerTokenFile: 'token', shares: [{id: 'docs', remoteWrites: true}]});
      expect(legacy.bearerTokens).toEqual([
        {label: TEAM_MEMORY_LEGACY_TOKEN_LABEL, tokenFile: '/config/token', writes: true},
      ]);
      expect(legacy.shares).toEqual([{id: 'docs', remoteProposals: false, remoteWrites: true}]);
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

  effectIt.effect('warns about an unknown root key and an unknown share key', () =>
    Effect.gen(function* () {
      const lines: string[] = [];
      const console = yield* Console.Console;
      const parsed = yield* parse({
        bearerTokenFile: 'token',
        remoteWrite: true,
        shares: [{id: 'docs', remoteWrite: true}],
      }).pipe(
        Effect.provideService(Console.Console, {
          ...console,
          error: (...args) => lines.push(EffectArray.join(args, ' ')),
        }),
      );
      expect(parsed.shares).toEqual([{id: 'docs', remoteProposals: false, remoteWrites: false}]);
      const text = EffectArray.join(lines, '\n');
      expect(text).toContain('share docs has unknown key remoteWrite');
      expect(text).toContain('config has unknown key remoteWrite');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('rejects an unknown bearer token key and names the token and the key, never a value', () =>
    Effect.gen(function* () {
      const rejected = (token: Readonly<Record<string, unknown>>) =>
        parse({bearerTokens: [{label: 'portal', tokenFile: 'portal'}, token], shares: baseShares}).pipe(
          Effect.flip,
          Effect.map(error => error.message),
        );
      const misspelled = yield* rejected({label: 'common-portal', tokenFile: 'token', write: false});
      expect(misspelled).toContain('common-portal');
      expect(misspelled).toMatch(/\bwrite\b/u);
      // Without a valid label, the message names the position of the token.
      for (const label of [{}, {label: 'Bad_Label'}]) {
        const unnamed = yield* rejected({...label, token: 'inline-secret-value', tokenFile: 'token'});
        expect(unnamed).toContain('bearer token 2');
        expect(unnamed).toMatch(/key token\b/u);
        expect(unnamed).not.toContain('inline-secret-value');
      }
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  const IDENTITY = {
    audience: 'team-memory',
    issuer: 'https://issuer.example.test',
    jwksUrl: 'https://issuer.example.test/jwks.json',
    publicUrl: 'https://memory.example.test/mcp',
  };
  const personal = (value: Readonly<Record<string, unknown>>, options: TeamMemoryConfigParseOptions = {}) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const config = {bearerTokenFile: 'token', identity: IDENTITY, shares: baseShares, version: 1, ...value};
      return yield* parseTeamMemoryServerConfig(JSON.stringify(config), '/config', path, options);
    });

  effectIt.effect('accepts identity and people, with no handoff right by default', () =>
    Effect.gen(function* () {
      const parsed = yield* personal({
        people: [
          {label: 'alice', shares: {docs: 'read', threadnote: 'write'}, subject: 'idp|alice'},
          {handoffs: 'write', label: 'bob', shares: {docs: 'propose'}, subject: 'idp|bob'},
        ],
      });
      expect(parsed.identity).toEqual({...IDENTITY, maxTokenLifetimeSeconds: 3600});
      expect(parsed.people).toEqual([
        {handoffs: 'none', label: 'alice', shares: {docs: 'read', threadnote: 'write'}, subject: 'idp|alice'},
        {handoffs: 'write', label: 'bob', shares: {docs: 'propose'}, subject: 'idp|bob'},
      ]);
      // Without people, the server verifies tokens, but no person has access.
      expect((yield* personal({})).people).toEqual([]);
      const plain = yield* parse({bearerTokenFile: 'token', shares: baseShares});
      expect(plain).not.toHaveProperty('identity');
      expect(plain).not.toHaveProperty('people');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('accepts http identity addresses only with the test option', () =>
    Effect.gen(function* () {
      for (const key of ['issuer', 'jwksUrl', 'publicUrl']) {
        const identity = {...IDENTITY, [key]: 'http://127.0.0.1:9/mcp'};
        expect((yield* Effect.flip(personal({identity}))).message).toContain(`identity ${key} must be an https URL`);
        expect((yield* personal({identity}, {allowHttpIdentity: true})).identity).toMatchObject(identity);
      }
      for (const url of ['https://user:pass@memory.example.test/mcp', 'https://memory.example.test/mcp?a=1', 'mcp'])
        expect((yield* Effect.flip(personal({identity: {...IDENTITY, publicUrl: url}}))).message).toContain(
          'publicUrl',
        );
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('rejects a wrong identity or person, and no message has the subject', () =>
    Effect.gen(function* () {
      const alice = {label: 'alice', shares: {docs: 'read'}, subject: 'alice@example.test'};
      const rejected: readonly (readonly [Readonly<Record<string, unknown>>, string])[] = [
        [{identity: {...IDENTITY, audiences: 'x'}}, 'identity has unknown key audiences'],
        [{identity: {...IDENTITY, maxTokenLifetimeSeconds: 0}}, 'maxTokenLifetimeSeconds'],
        [{identity: undefined, people: [alice]}, 'people needs identity'],
        [{people: {'alice@example.test': alice}}, 'people must be a list'],
        [{people: [{...alice, handoff: 'write'}]}, 'person alice has an unknown key. The allowed keys are'],
        [{people: [{...alice, 'alice@example.test': 'read'}]}, 'person alice has an unknown key.'],
        [{people: [{...alice, label: 'alice@example.test'}]}, 'person 1 needs a subject'],
        [{people: [{...alice, shares: {docs: 'admin'}}]}, 'person alice needs a subject'],
        [{people: [{...alice, shares: {other: 'read'}}]}, 'a share that is not in shares. The allowed shares are docs'],
        [{people: [{...alice, shares: {'alice@example.test': 'read'}}]}, 'a share that is not in shares.'],
        [{people: [alice, {...alice, subject: 'idp|2'}]}, 'the label alice is used more than once'],
        [{people: [{...alice, label: 'gateway'}]}, 'the label gateway is used more than once'],
        [{people: [alice, {...alice, label: 'alice-2'}]}, 'person alice-2 has the subject of an earlier person'],
      ];
      for (const [value, expected] of rejected) {
        const {message} = yield* Effect.flip(personal(value));
        expect(message).toContain(expected);
        expect(message).not.toContain('alice@example.test');
      }
      const path = yield* Path.Path;
      const broken = yield* Effect.flip(parseTeamMemoryServerConfig('{"people": alice@example.test', '/config', path));
      expect(broken.message).toContain('not valid JSON');
      expect(broken.message).not.toContain('alice');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
