import {it as effectIt} from '@effect/vitest';
import * as nodeFs from 'node:fs/promises';
import {
  Array as EffectArray,
  Console,
  Effect,
  FileSystem,
  Option,
  Path,
  Predicate,
  Schema,
  String as EffectString,
} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {sha256HexSync} from '@threadnote/platform/sha256';
import {
  TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS,
  type TeamMemoryTokenWrites,
} from '@threadnote/threadnote/team_memory_server/config';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {bearerTokenMatches, selectBearerToken} from '@threadnote/threadnote/team_memory_server/http';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {
  callIdentity,
  makeTeamMemoryFixture,
  TEAM_MEMORY_FIXTURE_TOKEN,
  TEAM_MEMORY_IDENTITY_TOOL,
  teamMemoryJsonRpc,
  writeTeamMemoryFixtureConfig,
} from '../helpers/team-memory-server.js';

const IdentityEnvelope = Schema.Struct({
  result: Schema.Struct({structuredContent: Schema.Struct({identity: Schema.Unknown})}),
});

/** One request log line as an object. */
const logLine = (line: string): Readonly<Record<string, unknown>> => {
  const parsed: unknown = JSON.parse(line);
  return Predicate.isObject(parsed) ? parsed : {};
};

const identityOf = (body: string) =>
  Schema.decodeUnknownSync(IdentityEnvelope)(teamMemoryJsonRpc(body)).result.structuredContent.identity;

describe('team memory server HTTP surface', () => {
  effectIt.effect('serves health without a token and refuses MCP and metrics without the bearer token', () =>
    Effect.gen(function* () {
      const fixture = yield* makeTeamMemoryFixture();
      expect((yield* fixture.request({path: '/healthz', token: null})).status).toBe(200);
      expect(yield* fixture.request({path: '/readyz', token: null})).toMatchObject({status: 200});
      for (const token of [null, 'wrong-token']) {
        const rejected = yield* fixture.request({
          body: {id: 1, jsonrpc: '2.0', method: 'tools/list', params: {}},
          headers: {'mcp-protocol-version': '2026-07-28'},
          token,
        });
        expect(rejected.status).toBe(401);
        expect(rejected.headers.get('www-authenticate')).toContain('Bearer');
        expect((yield* fixture.request({path: '/metrics', token})).status).toBe(401);
      }
      expect((yield* fixture.request({path: '/unknown'})).status).toBe(404);
      const digest = sha256HexSync('fixture');
      expect(bearerTokenMatches('bearer fixture', digest)).toBe(true);
      expect(bearerTokenMatches('Bearer fixturE', digest)).toBe(false);
      expect(bearerTokenMatches('Basic fixture', digest)).toBe(false);
      expect(bearerTokenMatches('Bearer fixture', undefined)).toBe(false);

      const padded = yield* fixture.stateless('tools/list', {padding: EffectString.repeat(2048)('x')});
      expect(padded.status).toBe(200);
      const small = yield* makeTeamMemoryFixture({limits: {maxRequestBodyBytes: 1024}});
      const refused = yield* small.stateless('tools/list', {padding: EffectString.repeat(2048)('x')});
      expect(refused.status).toBe(413);
      expect(JSON.parse(refused.body)).toMatchObject({failureCode: 'payload-too-large'});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('resolves the gateway identity and reloads shares when the config file changes', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const fixture = yield* makeTeamMemoryFixture();
      const readIdentity = (token?: string) =>
        callIdentity(fixture, {
          headers: {'x-forwarded-user-agent': 'cursor-agent/2.1'},
          ...(token === undefined ? {} : {token}),
        });

      const first = yield* readIdentity();
      expect(first.status).toBe(200);
      expect(identityOf(first.body)).toEqual({
        allowedShares: ['docs', 'mobile'],
        client: {name: 'cursor-agent/2.1', verified: false},
        policies: {docs: {proposals: false, writes: true}, mobile: {proposals: false, writes: true}},
        principal: 'gateway',
        token: 'gateway',
        writes: true,
      });

      yield* writeTeamMemoryFixtureConfig(
        fixture.configPath,
        ['docs', 'mobile', 'web-platform'],
        {},
        {reloadMarker: 'shares-include-web-platform'},
      );
      yield* TestClock.adjust(TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS);
      expect(identityOf((yield* readIdentity()).body)).toMatchObject({
        allowedShares: ['docs', 'mobile', 'web-platform'],
      });

      // An invalid change keeps the last valid config instead of dropping shares.
      yield* fs.writeFileString(fixture.configPath, '{"version": 1, "shares": []');
      yield* TestClock.adjust(TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS);
      expect(identityOf((yield* readIdentity()).body)).toMatchObject({
        allowedShares: ['docs', 'mobile', 'web-platform'],
      });
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('writes one request log line per MCP request without arguments, tokens or other headers', () =>
    Effect.gen(function* () {
      const lines: string[] = [];
      const console = yield* Console.Console;
      const fixture = yield* makeTeamMemoryFixture().pipe(
        Effect.provideService(Console.Console, {...console, log: (...args) => lines.push(String(args[0]))}),
      );
      const call = (args: Readonly<Record<string, unknown>>, headers: Readonly<Record<string, string>>) =>
        fixture.request({
          body: {
            id: 2,
            jsonrpc: '2.0',
            method: 'tools/call',
            params: {
              _meta: {
                'io.modelcontextprotocol/clientCapabilities': {},
                'io.modelcontextprotocol/clientInfo': {name: 'log-fixture', version: '1.0.0'},
                'io.modelcontextprotocol/protocolVersion': '2026-07-28',
              },
              arguments: args,
              name: TEAM_MEMORY_IDENTITY_TOOL,
            },
          },
          headers: {
            'mcp-method': 'tools/call',
            'mcp-name': TEAM_MEMORY_IDENTITY_TOOL,
            'mcp-protocol-version': '2026-07-28',
            'x-forwarded-user-agent': 'cursor-agent/2.1',
            ...headers,
          },
        });
      expect((yield* call({}, {'x-request-id': 'gateway-request-1'})).status).toBe(200);
      yield* call({note: 'argument-secret-value'}, {cookie: 'header-secret-value'});
      expect((yield* fixture.stateless('tools/list')).status).toBe(200);
      expect(lines).toHaveLength(3);
      const [first, second, list] = EffectArray.map(lines, logLine);
      expect(first).toMatchObject({
        caller: {client: 'unverified:cursor-agent/2.1', principal: 'gateway'},
        event: 'mcp-request',
        method: 'tools/call',
        outcome: 'ok',
        requestId: 'gateway-request-1',
        role: 'all',
        status: 200,
        token: 'gateway',
        tool: 'other',
      });
      expect(typeof first?.durationMs).toBe('number');
      expect(typeof first?.timestamp).toBe('string');
      expect(first?.sequence).toBeUndefined();
      // A request without a gateway ID gets a server ID.
      expect(String(second?.requestId)).toMatch(/^team-memory-/u);
      expect(list).toMatchObject({method: 'tools/list', outcome: 'ok'});
      expect(list?.tool).toBeUndefined();
      const text = EffectArray.join(lines, '\n');
      for (const secret of ['argument-secret-value', 'header-secret-value', TEAM_MEMORY_FIXTURE_TOKEN, 'log-fixture'])
        expect(text).not.toContain(secret);

      // A refused request is logged too, with its HTTP status as the outcome.
      lines.length = 0;
      yield* fixture.request({body: {id: 1, jsonrpc: '2.0', method: 'tools/list', params: {}}, token: null});
      expect(EffectArray.map(lines, logLine)).toEqual([
        expect.objectContaining({method: 'unknown', outcome: 'http-401', status: 401}),
      ]);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('rotates to a new token without a restart', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* makeTeamMemoryFixture();
      expect((yield* fixture.request({path: '/metrics'})).status).toBe(200);
      yield* fs.writeFileString(path.join(fixture.directory, 'token'), 'rotated-gateway-token-value\n');
      yield* TestClock.adjust(TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS);
      expect((yield* fixture.request({path: '/metrics'})).status).toBe(401);
      expect((yield* fixture.request({path: '/metrics', token: 'rotated-gateway-token-value'})).status).toBe(200);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('rotates to a same-size token written in place with the mtime held', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* makeTeamMemoryFixture();
      const tokenFile = path.join(fixture.directory, 'token');
      expect((yield* fixture.request({path: '/metrics'})).status).toBe(200);
      const before = yield* fs.stat(tokenFile);
      const rotated = EffectString.repeat(TEAM_MEMORY_FIXTURE_TOKEN.length)('x');
      yield* fs.writeFileString(tokenFile, `${rotated}\n`);
      const mtime = Option.getOrThrow(before.mtime);
      yield* Effect.promise(() => nodeFs.utimes(tokenFile, mtime, mtime));
      yield* TestClock.adjust(TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS);
      expect((yield* fixture.request({path: '/metrics'})).status).toBe(401);
      expect((yield* fixture.request({path: '/metrics', token: rotated})).status).toBe(200);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('fails closed when the token file is revoked, until a valid token appears', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* makeTeamMemoryFixture();
      const tokenFile = path.join(fixture.directory, 'token');
      const toolsList = fixture.stateless('tools/list');
      expect((yield* toolsList).status).toBe(200);

      for (const revoke of [fs.remove(tokenFile), fs.writeFileString(tokenFile, '  \n')]) {
        yield* revoke;
        yield* TestClock.adjust(TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS);
        expect((yield* toolsList).status).toBe(401);
        expect((yield* fixture.request({path: '/metrics'})).status).toBe(401);
        const readiness = yield* fixture.request({path: '/readyz', token: null});
        expect(readiness.status).toBe(503);
        expect(JSON.parse(readiness.body)).toEqual({reason: 'token-unavailable', status: 'not-ready'});
      }

      yield* fs.writeFileString(tokenFile, `${TEAM_MEMORY_FIXTURE_TOKEN}\n`);
      yield* TestClock.adjust(TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS);
      expect((yield* toolsList).status).toBe(200);
      expect((yield* fixture.request({path: '/readyz', token: null})).status).toBe(200);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('reports a bounded not-ready reason without paths or share names', () =>
    Effect.gen(function* () {
      const fixture = yield* makeTeamMemoryFixture({
        readiness: Effect.succeed({
          detail: 'share mobile local root /srv/threadnote/shared/mobile is missing',
          reason: 'share-root-missing',
        }),
      });
      const readiness = yield* fixture.request({path: '/readyz', token: null});
      expect(readiness.status).toBe(503);
      expect(JSON.parse(readiness.body)).toEqual({reason: 'share-root-missing', status: 'not-ready'});
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect(
    'resolves each bearer token, logs its label, reloads a token file, and reports a missing token by label',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const lines: string[] = [];
        const errors: string[] = [];
        const console = yield* Console.Console;
        const fixture = yield* makeTeamMemoryFixture().pipe(
          Effect.provideService(Console.Console, {
            ...console,
            error: (...args) => errors.push(EffectArray.join(args, ' ')),
            log: (...args) => lines.push(String(args[0])),
          }),
        );
        const directory = fixture.directory;
        yield* fs.writeFileString(path.join(directory, 'user-portal'), 'user-portal-secret\n');
        yield* fs.writeFileString(path.join(directory, 'common-portal'), 'common-portal-secret\n');
        yield* writeTeamMemoryFixtureConfig(
          fixture.configPath,
          ['docs', 'mobile'],
          {},
          {
            bearerTokens: [
              {label: 'user-portal', tokenFile: 'user-portal'},
              {label: 'common-portal', tokenFile: 'common-portal', writes: false},
            ],
            reloadMarker: 'bearer-token-labels',
          },
        );
        yield* TestClock.adjust(TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS);
        const readIdentity = (token: string, requestId: string) =>
          callIdentity(fixture, {
            headers: {'x-forwarded-user-agent': 'cursor-agent/2.1', 'x-request-id': requestId},
            token,
          });

        const writer = yield* readIdentity('user-portal-secret', 'writer-request');
        expect(writer.status).toBe(200);
        expect(identityOf(writer.body)).toMatchObject({
          principal: 'gateway',
          token: 'user-portal',
          writes: true,
        });
        const reader = yield* readIdentity('common-portal-secret', 'reader-request');
        expect(reader.status).toBe(200);
        expect(identityOf(reader.body)).toMatchObject({
          principal: 'gateway',
          token: 'common-portal',
          writes: false,
        });
        expect((yield* fixture.request({path: '/metrics', token: 'unknown-token'})).status).toBe(401);
        const logged = EffectArray.map(lines, logLine);
        expect(logged).toContainEqual(
          expect.objectContaining({
            caller: expect.objectContaining({principal: 'gateway'}),
            token: 'common-portal',
          }),
        );
        expect(EffectArray.join(lines, '\n')).not.toContain('common-portal-secret');
        expect(EffectArray.join(lines, '\n')).not.toContain('user-portal-secret');

        yield* fs.writeFileString(path.join(directory, 'user-portal'), 'rotated-user-portal-secret\n');
        yield* TestClock.adjust(TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS);
        expect((yield* fixture.request({path: '/metrics', token: 'user-portal-secret'})).status).toBe(401);
        expect((yield* fixture.request({path: '/metrics', token: 'rotated-user-portal-secret'})).status).toBe(200);

        yield* fs.remove(path.join(directory, 'common-portal'));
        yield* TestClock.adjust(TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS);
        const readiness = yield* fixture.request({path: '/readyz', token: null});
        expect(readiness.status).toBe(503);
        expect(JSON.parse(readiness.body)).toEqual({reason: 'token-unavailable', status: 'not-ready'});
        expect(EffectArray.join(errors, '\n')).toContain('common-portal');
        expect((yield* fixture.request({path: '/metrics', token: 'rotated-user-portal-secret'})).status).toBe(200);
      }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('uses the least privilege when two token files hold the same secret', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const lines: string[] = [];
      const errors: string[] = [];
      const console = yield* Console.Console;
      const fixture = yield* makeTeamMemoryFixture().pipe(
        Effect.provideService(Console.Console, {
          ...console,
          error: (...args) => errors.push(EffectArray.join(args, ' ')),
          log: (...args) => lines.push(String(args[0])),
        }),
      );
      const secret = 'shared-portal-secret';
      yield* fs.writeFileString(path.join(fixture.directory, 'user-portal'), `${secret}\n`);
      yield* fs.writeFileString(path.join(fixture.directory, 'common-portal'), `${secret}\n`);
      yield* writeTeamMemoryFixtureConfig(
        fixture.configPath,
        ['docs'],
        {},
        {
          bearerTokens: [
            {label: 'user-portal', tokenFile: 'user-portal'},
            {label: 'common-portal', tokenFile: 'common-portal', writes: false},
          ],
          reloadMarker: 'shared-secret-tokens',
        },
      );
      yield* TestClock.adjust(TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS);
      const readIdentity = () => callIdentity(fixture, {token: secret});
      const response = yield* readIdentity();
      expect(response.status).toBe(200);
      expect(identityOf(response.body)).toMatchObject({principal: 'gateway', token: 'common-portal', writes: false});
      const entries = (...writes: readonly TeamMemoryTokenWrites[]) =>
        EffectArray.map(writes, value => ({digest: sha256HexSync(secret), label: String(value), writes: value}));
      for (const [selected, tokens] of [
        ['propose', entries(true, 'propose')],
        ['propose', entries('propose', true)],
        ['false', entries('propose', false)],
      ] as const)
        expect(selectBearerToken(`Bearer ${secret}`, tokens)?.label).toBe(selected);
      yield* TestClock.adjust(TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS);
      expect(identityOf((yield* readIdentity()).body)).toMatchObject({token: 'common-portal', writes: false});
      const sharedSecretWarnings = EffectArray.filter(errors, line => EffectString.includes('share one secret')(line));
      expect(sharedSecretWarnings).toHaveLength(1);
      expect(sharedSecretWarnings[0]).toContain('user-portal and common-portal');
      expect(EffectArray.join(errors, '\n')).not.toContain('is read-only, so this request cannot write');
      expect(EffectArray.map(lines, logLine)).toContainEqual(
        expect.objectContaining({token: 'common-portal', caller: expect.objectContaining({principal: 'gateway'})}),
      );
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('reloads the share policies into the next request identity', () =>
    Effect.gen(function* () {
      const errors: string[] = [];
      const console = yield* Console.Console;
      const fixture = yield* makeTeamMemoryFixture().pipe(
        Effect.provideService(Console.Console, {
          ...console,
          error: (...args) => errors.push(EffectArray.join(args, ' ')),
        }),
      );
      const readIdentity = () => callIdentity(fixture);
      expect(identityOf((yield* readIdentity()).body)).toMatchObject({
        policies: {docs: {proposals: false, writes: true}, mobile: {proposals: false, writes: true}},
        writes: true,
      });
      yield* writeTeamMemoryFixtureConfig(
        fixture.configPath,
        [{id: 'docs', remoteProposals: true, remoteWrites: false}, 'mobile'],
        {},
        {reloadMarker: 'docs-remote-writes-false'},
      );
      yield* TestClock.adjust(TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS);
      expect(identityOf((yield* readIdentity()).body)).toMatchObject({
        policies: {docs: {proposals: true, writes: false}, mobile: {proposals: false, writes: true}},
      });
      expect(EffectArray.join(errors, '\n')).toContain(
        'Team memory shares without remote writes: docs. Set remoteWrites: true on a share to allow durable writes from remote agents.',
      );
    }).pipe(provideTestLayer(ApplicationLayer)),
  );
});
