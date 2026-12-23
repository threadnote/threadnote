import {it as effectIt} from '@effect/vitest';
import {Console, Effect, Record as EffectRecord, String as EffectString} from 'effect';
import {generateKeyPair} from 'jose';
import {describe, expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {
  callIdentity,
  makeTeamMemoryFixture,
  startTestIssuer,
  TEST_AUDIENCE,
  TEST_CHALLENGE,
  TEST_PUBLIC_URL,
} from '../helpers/team-memory-server.js';

const ALICE = 'idp|alice-subject';
const PEOPLE = [{handoffs: 'read', label: 'alice', shares: {docs: 'write'}, subject: ALICE}];
const METADATA_PATH = '/.well-known/oauth-protected-resource';

const personalFixture = Effect.gen(function* () {
  const issuer = yield* startTestIssuer();
  const fixture = yield* makeTeamMemoryFixture({identity: issuer.identity, people: PEOPLE});
  return {fixture, issuer};
});

const seconds = () => Math.floor(Date.now() / 1000);

describe('team memory personal identity', () => {
  effectIt.live(
    'accepts a correct personal token and gives the request the label and the rights, not the subject',
    () =>
      Effect.gen(function* () {
        const {fixture, issuer} = yield* personalFixture;
        const response = yield* callIdentity(fixture, {
          headers: {'x-forwarded-user-agent': 'cursor/1.0'},
          token: yield* issuer.token(ALICE),
        });
        expect(response.status).toBe(200);
        expect(response.body).toContain('"principal":"person"');
        expect(response.body).toContain('"label":"alice"');
        expect(response.body).toContain('"rights":{"docs":"write"}');
        expect(response.body).not.toContain('mobile');
        expect(response.body).not.toContain(ALICE);
        // The accepted lifetime follows the config, not the 10 minutes of the graph tokens.
        const now = seconds();
        const long = yield* issuer.token(ALICE, {exp: now + 1700, iat: now - 1800});
        expect((yield* callIdentity(fixture, {token: long})).status).toBe(200);
      }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.live('refuses a wrong signature, issuer, audience, algorithm and lifetime, and an expired token', () =>
    Effect.gen(function* () {
      const {fixture, issuer} = yield* personalFixture;
      const other = yield* Effect.promise(() => generateKeyPair('RS256'));
      const now = seconds();
      const refused = {
        algorithm: yield* issuer.token(ALICE, {}, new TextEncoder().encode(EffectString.repeat(32)('x')), 'HS256'),
        audience: yield* issuer.token(ALICE, {aud: 'another-service'}),
        expired: yield* issuer.token(ALICE, {exp: now - 60, iat: now - 300}),
        issuer: yield* issuer.token(ALICE, {iss: 'https://issuer.example.test'}),
        lifetime: yield* issuer.token(ALICE, {exp: now + 3700}),
        'no JWT': 'not-a-token',
        'old age': yield* issuer.token(ALICE, {exp: now + 60, iat: now - 3700}),
        'second audience': yield* issuer.token(ALICE, {aud: [TEST_AUDIENCE, 'another-service']}),
        signature: yield* issuer.token(ALICE, {}, other.privateKey),
      };
      for (const [name, token] of EffectRecord.toEntries(refused)) {
        const response = yield* callIdentity(fixture, {token});
        expect(response.status, name).toBe(401);
        expect(response.headers.get('www-authenticate'), name).toBe(TEST_CHALLENGE);
      }
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.live('a key service that is down refuses only personal tokens', () =>
    Effect.gen(function* () {
      const {fixture, issuer} = yield* personalFixture;
      yield* issuer.stop;
      expect((yield* callIdentity(fixture, {token: yield* issuer.token(ALICE)})).status).toBe(401);
      expect((yield* callIdentity(fixture)).status).toBe(200);
      for (const path of ['/healthz', '/readyz'])
        expect((yield* fixture.request({path, token: null})).status, path).toBe(200);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.live('refuses metrics and share health to a person, and everything to a person without a rule', () =>
    Effect.gen(function* () {
      const {fixture, issuer} = yield* personalFixture;
      const alice = yield* issuer.token(ALICE);
      for (const path of ['/metrics', '/healthz/shares']) {
        const refused = yield* fixture.request({path, token: alice});
        expect(refused, path).toMatchObject({body: JSON.stringify({error: 'forbidden'}), status: 403});
        expect((yield* fixture.request({path})).status, path).toBe(200);
      }
      const stranger = yield* issuer.token('idp|stranger');
      expect((yield* callIdentity(fixture, {token: stranger})).status).toBe(403);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.live('serves the resource metadata without a token, with the addresses of the config', () =>
    Effect.gen(function* () {
      const {fixture, issuer} = yield* personalFixture;
      for (const path of [METADATA_PATH, `${METADATA_PATH}/mcp`]) {
        const metadata = yield* fixture.request({path, token: null});
        expect(metadata.status, path).toBe(200);
        expect(JSON.parse(metadata.body), path).toEqual({
          authorization_servers: [issuer.identity.issuer],
          bearer_methods_supported: ['header'],
          resource: TEST_PUBLIC_URL,
        });
      }
      expect((yield* fixture.request({path: `${METADATA_PATH}/other`, token: null})).status).toBe(404);
      // Without the identity key, the route does not exist and a personal token is only a wrong token.
      const plain = yield* makeTeamMemoryFixture();
      expect((yield* plain.request({path: METADATA_PATH, token: null})).status).toBe(404);
      const refused = yield* callIdentity(plain, {token: yield* issuer.token(ALICE)});
      expect(refused.status).toBe(401);
      expect(refused.headers.get('www-authenticate')).toBe('Bearer realm="threadnote"');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.live('logs and counts a personal request with the label only', () =>
    Effect.gen(function* () {
      const lines: string[] = [];
      const console = yield* Console.Console;
      const {fixture, issuer} = yield* personalFixture.pipe(
        Effect.provideService(Console.Console, {...console, log: (...args) => lines.push(String(args[0]))}),
      );
      const token = yield* issuer.token(ALICE);
      yield* callIdentity(fixture, {headers: {'x-forwarded-user-agent': 'cursor/1.0'}, token});
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] ?? '')).toMatchObject({
        caller: {client: 'person:alice;unverified:cursor/1.0', principal: 'person'},
        outcome: 'ok',
        token: 'alice',
      });
      const metrics = (yield* fixture.request({path: '/metrics'})).body;
      for (const secret of [ALICE, 'mail.example.test', token]) {
        expect(lines[0]).not.toContain(secret);
        expect(metrics).not.toContain(secret);
      }
      expect(metrics).not.toContain('alice');
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
