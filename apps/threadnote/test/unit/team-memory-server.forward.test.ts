import {it as effectIt} from '@effect/vitest';
import {Effect, Exit, Path, Predicate} from 'effect';
import * as HttpServerResponse from 'effect/http/HttpServerResponse';
import {createServer, type Server} from 'node:net';
import {describe, expect} from 'vitest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {
  DEFAULT_TEAM_MEMORY_LIMITS,
  parseTeamMemoryServerConfig,
  type TeamMemoryPerson,
  teamMemoryPersonIdentity,
  teamMemoryRequestIdentity,
} from '@threadnote/threadnote/team_memory_server/config';
import {
  forwardTimeoutMilliseconds,
  makeTeamMemoryForwarder,
  makeTeamMemoryReaderRoute,
  TEAM_MEMORY_WRITER_ANSWER_LOST,
  type TeamMemoryForwardedResponse,
} from '@threadnote/threadnote/team_memory_server/forward';
import {CurrentTeamMemoryRequestLogEntry} from '@threadnote/threadnote/team_memory_server/request_log';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {makeTeamMemoryFixture, teamMemoryJsonRpc} from '../helpers/team-memory-server.js';

const USER = 'route-user';
const STALE = `threadnote://user/${USER}/memories/shared/docs/durable/projects/mobile-app/release-train.md`;
const FRESH = `threadnote://user/${USER}/memories/shared/docs/durable/projects/mobile-app/cache-policy.md`;

const CONFIG = {limits: DEFAULT_TEAM_MEMORY_LIMITS, shares: [{id: 'docs'}, {id: 'mobile'}]};
const GROUP = teamMemoryRequestIdentity(CONFIG, {}, {label: 'gateway', writes: true});

type Fields = Readonly<Record<string, unknown>>;
const fields = (value: unknown): Fields => (Predicate.isObject(value) ? value : {});

/** A route over a stub reader and a stub writer; `forwarded` counts the calls that went to the writer. */
const makeRoute = (options: {
  readonly identity?: unknown;
  readonly reached?: boolean;
  readonly stale?: readonly string[];
  readonly writer?: TeamMemoryForwardedResponse | typeof TEAM_MEMORY_WRITER_ANSWER_LOST;
}) => {
  const forwarded: string[] = [];
  const route = makeTeamMemoryReaderRoute({
    forwarder: {
      forward: request =>
        Effect.sync(() => {
          forwarded.push(request.body);
          return options.writer;
        }),
    },
    reader: {
      reach: () => Effect.succeed(options.reached ?? true),
      sequences: () => ({overlaySequence: 7, snapshotSequence: 4}),
      staleUris: () => options.stale ?? [],
    },
    user: USER,
  });
  const local = HttpServerResponse.jsonUnsafe({
    id: 2,
    jsonrpc: '2.0',
    result: {content: [{text: 'local copy', type: 'text'}], structuredContent: {served: 'reader'}},
  });
  /** One tool call through the route; returns the JSON-RPC result. */
  const call = (name: string, input: Fields) =>
    Effect.gen(function* () {
      const response = yield* route(
        {
          body: JSON.stringify({id: 2, jsonrpc: '2.0', method: 'tools/call', params: {arguments: input, name}}),
          headers: {},
          identity: options.identity ?? GROUP,
        },
        Effect.succeed(local),
      );
      const web = HttpServerResponse.toWeb(response);
      return fields(fields(teamMemoryJsonRpc(yield* Effect.promise(() => web.text()))).result);
    });
  return {call, forwarded};
};

const writerAnswer: TeamMemoryForwardedResponse = {
  body: JSON.stringify({id: 2, jsonrpc: '2.0', result: {content: [{text: 'writer copy', type: 'text'}]}}),
  contentType: 'application/json',
  status: 200,
};

const text = (result: Fields) => JSON.stringify(result.content);

describe('team memory reader route', () => {
  effectIt.effect('a read with minSequence is served locally once reached, else forwarded, else marked stale', () =>
    Effect.gen(function* () {
      const reached = makeRoute({writer: writerAnswer});
      const local = yield* reached.call('read_context', {minSequence: 7, uri: FRESH});
      expect(text(local)).toContain('local copy');
      expect(fields(local.structuredContent)).toMatchObject({overlaySequence: 7, snapshotSequence: 4});
      expect(reached.forwarded).toHaveLength(0);

      const behind = makeRoute({reached: false, writer: writerAnswer});
      expect(text(yield* behind.call('recall_context', {minSequence: 9, query: 'release'}))).toContain('writer copy');
      expect(behind.forwarded).toHaveLength(1);

      const writerDown = makeRoute({reached: false});
      const degraded = yield* writerDown.call('read_context', {minSequence: 9, uri: FRESH});
      expect(text(degraded)).toContain('older than minSequence 9');
      expect(fields(degraded.structuredContent)).toMatchObject({minSequence: 9, readerFreshness: 'stale'});
    }),
  );

  effectIt.effect('a person gets no notice of a stale memory or handoff without the right to read it', () =>
    Effect.gen(function* () {
      const handoff = `threadnote://user/${USER}/memories/handoffs/active/docs/release.md`;
      const person = (shares: TeamMemoryPerson['shares'], handoffs: TeamMemoryPerson['handoffs']) =>
        teamMemoryPersonIdentity(CONFIG, {}, {handoffs, label: 'bob', shares});
      const stale = [STALE, handoff];
      const hidden = makeRoute({identity: person({mobile: 'write'}, 'none'), stale, writer: writerAnswer});
      const recall = yield* hidden.call('recall_context', {query: 'release'});
      expect(text(recall)).toContain('local copy');
      expect(JSON.stringify(recall)).not.toMatch(/stale|release-train|handoffs/iu);
      for (const uri of [STALE, handoff, 'threadnote://memory/tn_release_train'])
        expect(text(yield* hidden.call('read_context', {uri})), uri).toContain('local copy');
      expect(hidden.forwarded).toHaveLength(0);

      const visible = makeRoute({identity: person({docs: 'read'}, 'read'), stale});
      expect(fields((yield* visible.call('recall_context', {query: 'release'})).structuredContent)).toMatchObject({
        staleUris: stale,
      });
    }),
  );

  effectIt.effect('a stale URI in any accepted form goes to the writer, and recall and list name it', () =>
    Effect.gen(function* () {
      const route = makeRoute({stale: [STALE], writer: writerAnswer});
      // The compact path, with whitespace, the identity alias, and both with an anchor reach the writer.
      const compact = ' memories/shared/docs/durable/projects/mobile-app/release-train.md ';
      for (const uri of [
        compact,
        'threadnote://memory/tn_release_train',
        `${STALE}#rollout`,
        'threadnote://memory/tn_release_train#rollout',
      ])
        expect(text(yield* route.call('read_context', {uris: [uri]})), uri).toContain('writer copy');
      expect(text(yield* route.call('read_context', {uri: `${FRESH}#rollout`}))).toContain('local copy');
      expect(route.forwarded).toHaveLength(4);

      const recall = yield* route.call('recall_context', {query: 'release'});
      expect(text(recall)).toContain(STALE);
      expect(fields(recall.structuredContent)).toMatchObject({readerFreshness: 'stale', staleUris: [STALE]});
      expect(text(yield* route.call('list_context', {uri: 'memories/shared/docs'}))).toContain(STALE);
      expect(text(yield* route.call('list_context', {uri: 'memories/shared/mobile'}))).not.toContain(STALE);
      expect(route.forwarded).toHaveLength(4);

      const writerDown = makeRoute({stale: [STALE]});
      const degraded = yield* writerDown.call('read_context', {uri: compact});
      expect(text(degraded)).toContain('local copy');
      expect(text(degraded)).toContain(`does not have the newest version of ${STALE}`);
    }),
  );

  effectIt.effect('a write while the writer is down returns busy, a lost answer says it may be written', () =>
    Effect.gen(function* () {
      const route = makeRoute({});
      const busy = yield* route.call('remember_context', {kind: 'durable', text: 'A write.'});
      expect(busy.isError).toBe(true);
      expect(fields(busy.structuredContent)).toMatchObject({failureCode: 'busy', retryAfterMs: 5000, retrySafe: true});
      expect(route.forwarded).toHaveLength(1);

      // A write whose answer is lost after it was sent can have been written.
      const lost = yield* makeRoute({writer: TEAM_MEMORY_WRITER_ANSWER_LOST}).call('remember_context', {
        kind: 'durable',
        text: 'A write.',
      });
      expect(lost.isError).toBe(true);
      expect(text(lost)).toContain('memory_write_status');
      expect(text(lost)).not.toContain('Nothing was written');
      expect(fields(lost.structuredContent)).toMatchObject({
        failureCode: 'writer-answer-lost',
        retrySafe: true,
        state: 'unknown',
      });
      // A status check only reads, so a lost answer does not say that something may have been written.
      const status = yield* makeRoute({writer: TEAM_MEMORY_WRITER_ANSWER_LOST}).call('memory_write_status', {});
      expect(text(status)).toContain('nothing changed');
      expect(text(status)).not.toContain('may have been written');
    }),
  );

  effectIt.live('the forwarder tells a writer that it did not reach from an answer that it lost', () =>
    Effect.gen(function* () {
      const request = {body: '{}', headers: {'content-type': 'application/json'}};
      const silent = yield* Effect.acquireRelease(
        Effect.sync(() => Bun.serve({fetch: () => new Promise<Response>(() => undefined), port: 0})),
        server => Effect.promise(() => server.stop(true)),
      );
      expect(yield* makeTeamMemoryForwarder(`http://127.0.0.1:${silent.port}`, 200).forward(request)).toBe(
        TEAM_MEMORY_WRITER_ANSWER_LOST,
      );
      const closed = Bun.serve({fetch: () => new Response(''), port: 0});
      const port = closed.port;
      yield* Effect.promise(() => closed.stop(true));
      expect(yield* makeTeamMemoryForwarder(`http://127.0.0.1:${port}`, 5000).forward(request)).toBeUndefined();
      // A connection reset after the request was sent, and a gateway answer, can follow a write that ran.
      const reset = yield* Effect.acquireRelease(
        Effect.callback<Server>(resume => {
          const server = createServer(socket => socket.on('data', () => socket.resetAndDestroy()));
          server.listen(0, '127.0.0.1', () => resume(Effect.succeed(server)));
        }),
        server => Effect.callback<void>(resume => void server.close(() => resume(Effect.void))),
      );
      const address = reset.address();
      const resetPort = Predicate.isObject(address) ? address.port : 0;
      expect(yield* makeTeamMemoryForwarder(`http://127.0.0.1:${resetPort}`, 5000).forward(request)).toBe(
        TEAM_MEMORY_WRITER_ANSWER_LOST,
      );
      const requestIds: (string | null)[] = [];
      const gateway = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            fetch: received => {
              requestIds.push(received.headers.get('x-request-id'));
              return new Response('bad gateway', {status: 502});
            },
            port: 0,
          }),
        ),
        server => Effect.promise(() => server.stop(true)),
      );
      // The writer gets the request ID of the reader log line, not the raw caller header.
      expect(
        yield* makeTeamMemoryForwarder(`http://127.0.0.1:${gateway.port}`, 5000)
          .forward({...request, headers: {...request.headers, 'x-request-id': 'raw caller value'}})
          .pipe(Effect.provideService(CurrentTeamMemoryRequestLogEntry, {requestId: 'reader-request-1'})),
      ).toBe(TEAM_MEMORY_WRITER_ANSWER_LOST);
      expect(requestIds).toEqual(['reader-request-1']);
    }),
  );

  effectIt.effect('a forwarded call ends after the writer deadline and before the 60-second gateway limit', () =>
    Effect.sync(() => {
      // The default deadline of 50 seconds: before, the reader answered at 60 seconds, after the gateway stopped the call.
      expect(forwardTimeoutMilliseconds(50)).toBe(55_000);
      expect(forwardTimeoutMilliseconds(59)).toBe(58_000);
    }),
  );

  effectIt.live('a 401 of the writer keeps its challenge through the forwarder and the reader', () =>
    Effect.gen(function* () {
      const challenge = 'Bearer realm="threadnote", resource_metadata="https://memory.example.test/metadata"';
      const writer = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            fetch: () =>
              Response.json({error: 'unauthorized'}, {headers: {'www-authenticate': challenge}, status: 401}),
            port: 0,
          }),
        ),
        server => Effect.promise(() => server.stop(true)),
      );
      const route = makeTeamMemoryReaderRoute({
        forwarder: makeTeamMemoryForwarder(`http://127.0.0.1:${writer.port}`, 5000),
        reader: {
          reach: () => Effect.succeed(true),
          sequences: () => ({overlaySequence: 1, snapshotSequence: 1}),
          staleUris: () => [],
        },
        user: USER,
      });
      const params = {arguments: {kind: 'durable', project: 'docs', text: 'A write.'}, name: 'remember_context'};
      const response = yield* route(
        {body: JSON.stringify({id: 2, jsonrpc: '2.0', method: 'tools/call', params}), headers: {}, identity: GROUP},
        Effect.die('A write is not served by the reader.'),
      );
      expect(response.status).toBe(401);
      expect(response.headers['www-authenticate']).toBe(challenge);
    }),
  );

  effectIt.effect('a reader refuses a 2025 handshake with 400', () =>
    Effect.gen(function* () {
      const fixture = yield* makeTeamMemoryFixture({readerRoute: (_request, local) => local});
      expect((yield* fixture.initialize()).status).toBe(400);
      // The MCP layer opens a session for an initialize body also when the header names the stateless revision.
      const withStatelessHeader = yield* fixture.initialize('2025-06-18', undefined, '2026-07-28');
      expect(withStatelessHeader.status).toBe(400);
      expect(withStatelessHeader.headers.get('mcp-session-id')).toBeNull();
      expect((yield* fixture.stateless('tools/list')).status).toBe(200);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('writerUrl allows an origin only', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const parse = (writerUrl: string) =>
        Effect.exit(
          parseTeamMemoryServerConfig(
            JSON.stringify({bearerTokenFile: 'token', shares: [{id: 'docs'}], version: 1, writerUrl}),
            '/config',
            path,
          ),
        );
      for (const accepted of ['http://threadnote-writer:8080', 'https://writer.internal/', 'http://[::1]:8080'])
        expect(Exit.isSuccess(yield* parse(accepted)), accepted).toBe(true);
      for (const refused of [
        'http://user:secret@writer:8080',
        'http://writer:8080/mcp',
        'http://writer:8080?next=1',
        'http://writer:8080#part',
        'ftp://writer',
      ])
        expect(Exit.isFailure(yield* parse(refused)), refused).toBe(true);
    }).pipe(provideTestLayer(ApplicationLayer)),
  );

  effectIt.effect('forwards the authorization header and returns the writer token-read-only refusal', () =>
    Effect.gen(function* () {
      const seen: Array<Readonly<Record<string, string | undefined>>> = [];
      const refusal: TeamMemoryForwardedResponse = {
        body: JSON.stringify({
          id: 2,
          jsonrpc: '2.0',
          result: {
            content: [{text: 'This token allows no writes.', type: 'text'}],
            isError: true,
            structuredContent: {failureCode: 'token-read-only', retrySafe: false},
          },
        }),
        contentType: 'application/json',
        status: 200,
      };
      const route = makeTeamMemoryReaderRoute({
        forwarder: {
          forward: request =>
            Effect.sync(() => {
              seen.push(request.headers);
              return refusal;
            }),
        },
        reader: {
          reach: () => Effect.succeed(true),
          sequences: () => ({overlaySequence: 1, snapshotSequence: 1}),
          staleUris: () => [],
        },
        user: USER,
      });
      const response = yield* route(
        {
          body: JSON.stringify({
            id: 2,
            jsonrpc: '2.0',
            method: 'tools/call',
            params: {arguments: {kind: 'durable', project: 'docs', text: 'A write.'}, name: 'remember_context'},
          }),
          headers: {authorization: 'Bearer common-portal-secret'},
          identity: GROUP,
        },
        Effect.succeed(HttpServerResponse.jsonUnsafe({id: 2, jsonrpc: '2.0', result: {content: []}})),
      );
      const web = HttpServerResponse.toWeb(response);
      const result = fields(fields(teamMemoryJsonRpc(yield* Effect.promise(() => web.text()))).result);
      expect(seen[0]?.authorization).toBe('Bearer common-portal-secret');
      expect(result.isError).toBe(true);
      expect(fields(result.structuredContent)).toMatchObject({failureCode: 'token-read-only', retrySafe: false});
    }),
  );
});
