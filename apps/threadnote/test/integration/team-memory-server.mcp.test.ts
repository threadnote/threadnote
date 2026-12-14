import {it as effectIt} from '@effect/vitest';
import {
  Array as EffectArray,
  Duration,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Predicate,
  Schedule,
  Schema,
  String as EffectString,
} from 'effect';
import {McpClient, McpProtocol, McpSchema} from 'effect/ai';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as HttpClient from 'effect/http/HttpClient';
import * as HttpClientRequest from 'effect/http/HttpClientRequest';
import {describe, expect} from 'vitest';
import {loadRecallIndexData} from '@threadnote/recall/index';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {CORE_EMBEDDING_MODEL_ID} from '@threadnote/inference/models/builtin';
import {readModelSelection} from '@threadnote/inference/models/selection';
import {TEAM_MEMORY_TOOL_NAMES} from '@threadnote/threadnote/mcp/toolset';
import {makeTeamMemoryForwarder} from '@threadnote/threadnote/team_memory_server/forward';
import {TEAM_MEMORY_WRITE_JOURNAL_PATH} from '@threadnote/threadnote/team_memory_server/write_journal';
import {runCommand} from '@threadnote/threadnote/utils';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {teamMemoryJsonRpc} from '../helpers/team-memory-server.js';

const TOKEN = 'integration-gateway-token';
const USER = 'team-memory-user';
const SHARES = ['docs', 'mobile'] as const;
class RecallNotReady extends Schema.TaggedError<RecallNotReady, {readonly brand: unique symbol}>()('RecallNotReady', {
  content: Schema.String,
}) {}

const RECALL_ATTEMPTS = 10;
const LISTENING = /listening on (http:\/\/127\.0\.0\.1:\d+\/mcp)/u;

const memoryDocument = (share: string) =>
  EffectArray.join(
    [
      'MEMORY',
      'kind: durable',
      'status: active',
      'project: demo',
      `topic: ${share}-cache`,
      '',
      `The ${share} share records the cache eviction contract for demo.`,
      '',
    ],
    '\n',
  );

/** A data home with two registered read-write shares, one memory each, and a ready lexical index. */
const makeTwoShareHome = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-mcp-'});
  const home = path.join(root, 'home');
  const teams: Record<string, unknown> = {};
  for (const share of SHARES) {
    const memoryDirectory = path.join(home, 'data', 'local', 'user', USER, 'memories', 'shared', share);
    const projectDirectory = path.join(memoryDirectory, 'durable', 'projects', 'demo');
    yield* fs.makeDirectory(projectDirectory, {recursive: true});
    yield* fs.makeDirectory(path.join(home, 'shared', share), {recursive: true});
    yield* fs.writeFileString(path.join(projectDirectory, `${share}-cache.md`), memoryDocument(share));
    teams[share] = {
      access: 'read-write',
      addedAt: '2026-12-01T00:00:00.000Z',
      gitdir: path.join(home, 'share', 'teams', `${share}.gitdir`),
      name: share,
      remote: `git@example.test:team/${share}.git`,
      worktree: path.join(home, 'shared', share),
    };
  }
  yield* fs.makeDirectory(path.join(home, 'share'), {recursive: true});
  yield* fs.writeFileString(path.join(home, 'share', 'teams.json'), JSON.stringify({teams, version: 1}));
  yield* fs.writeFileString(path.join(root, 'token'), `${TOKEN}\n`);
  yield* fs.writeFileString(
    path.join(root, 'config.json'),
    JSON.stringify({
      bearerTokenFile: 'token',
      objectStore: {directory: 'object-store'},
      shares: EffectArray.map(SHARES, id => ({id, remote: `git@example.test:team/${id}.git`})),
      version: 1,
    }),
  );
  const manifestPath = path.join(home, 'seed-manifest.yaml');
  yield* loadRecallIndexData(
    {account: 'local', agentContextHome: home, manifestPath, user: USER},
    {includeInactive: false, validateNow: true},
  );
  return {configPath: path.join(root, 'config.json'), home, manifestPath};
});

const SHUTDOWN_GRACE_MILLISECONDS = 5_000;

/** Reads a pipe to its end for the whole run, so a full pipe never blocks the server. */
const drain = (stream: ReadableStream<Uint8Array>, output: {text: string}) =>
  (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) output.text += decoder.decode(chunk, {stream: true});
  })().catch(() => {});

/** Starts `threadnote serve --http` on a free loopback port and returns its MCP URL and its captured stderr. */
const startServer = Effect.fnUntraced(function* (fixture: {configPath: string; home: string; manifestPath: string}) {
  const stderr = {text: ''};
  const stdout = {text: ''};
  const child = yield* Effect.acquireRelease(
    Effect.sync(() => {
      const child = Bun.spawn(
        [
          process.execPath,
          'apps/threadnote/src/standalone.ts',
          'serve',
          '--http',
          '--role',
          'all',
          '--config',
          fixture.configPath,
          '--port',
          '0',
          '--admin-port',
          '0',
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            NO_COLOR: '1',
            THREADNOTE_ACCOUNT: 'local',
            THREADNOTE_TEAM_MEMORY_ALLOW_LOCAL_OBJECT_STORE: '1',
            THREADNOTE_HOME: fixture.home,
            THREADNOTE_MANIFEST: fixture.manifestPath,
            THREADNOTE_USER: USER,
          },
          stderr: 'pipe',
          stdout: 'pipe',
        },
      );
      void drain(child.stderr, stderr);
      void drain(child.stdout, stdout);
      return child;
    }),
    // SIGTERM first; SIGKILL when the server has not exited within the grace period; then a bounded wait.
    child =>
      Effect.promise(async () => {
        const exitedWithin = (milliseconds: number) =>
          Promise.race([
            child.exited.then(() => true),
            new Promise<boolean>(resolve => setTimeout(() => resolve(false), milliseconds)),
          ]);
        child.kill('SIGTERM');
        if (await exitedWithin(SHUTDOWN_GRACE_MILLISECONDS)) return;
        child.kill('SIGKILL');
        await exitedWithin(SHUTDOWN_GRACE_MILLISECONDS);
      }),
  );
  // Polls with Effect, so the timeout interrupts the loop; a server that exits before it listens fails at once.
  const url = yield* Effect.gen(function* () {
    for (;;) {
      const match = LISTENING.exec(stderr.text);
      if (match?.[1]) return match[1];
      if (child.exitCode !== null)
        return yield* Effect.die(
          new Error(
            `threadnote serve exited with code ${child.exitCode} before it listened:\n${stderr.text}\n${stdout.text}`,
          ),
        );
      yield* Effect.sleep(Duration.millis(50));
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: Duration.seconds(60),
      orElse: () =>
        Effect.die(new Error(`threadnote serve did not listen within 60 seconds:\n${stderr.text}\n${stdout.text}`)),
    }),
  );
  return {stderr, stdout, url};
});

const resultUris = (result: McpSchema.CallToolResult): readonly string[] => {
  const structured = result.structuredContent;
  if (typeof structured !== 'object' || structured === null || !('results' in structured)) return [];
  const results = structured.results;
  return EffectArray.isArray(results)
    ? EffectArray.flatMap(results, (hit: unknown) =>
        typeof hit === 'object' && hit !== null && 'uri' in hit && typeof hit.uri === 'string' ? [hit.uri] : [],
      )
    : [];
};

describe('team memory server over MCP Streamable HTTP', () => {
  effectIt.live(
    'lists exactly the memory tools with the agent contract markers and recalls across two shares behind the bearer token',
    () =>
      Effect.gen(function* () {
        const fixture = yield* makeTwoShareHome();
        const server = yield* startServer(fixture);
        const url = server.url;
        // The server installs and selects the bundled core embedding model before it listens.
        expect((yield* readModelSelection(fixture.home)).roles.embedding).toBe(CORE_EMBEDDING_MODEL_ID);

        const unauthorized = yield* HttpClient.execute(
          HttpClientRequest.post(url).pipe(
            HttpClientRequest.setHeader('accept', 'application/json, text/event-stream'),
            HttpClientRequest.bodyJsonUnsafe({id: 1, jsonrpc: '2.0', method: 'tools/list', params: {}}),
          ),
        ).pipe(provideTestLayer(FetchHttpClient.layer));
        expect(unauthorized.status).toBe(401);

        yield* Effect.gen(function* () {
          // oxlint-disable-next-line effecttsgo/experimental-api-usage
          const client = yield* McpClient.McpClient;
          const tools = yield* client.listTools();
          expect(EffectArray.map(tools, tool => tool.name).sort()).toEqual([...TEAM_MEMORY_TOOL_NAMES].sort());
          const recall = Option.getOrThrow(EffectArray.findFirst(tools, tool => tool.name === 'recall_context'));
          // The minimum agent contract: an agent without a skill reads it from the tool list.
          for (const name of ['recall_context', 'remember_context']) {
            const description = Option.getOrThrow(EffectArray.findFirst(tools, tool => tool.name === name)).description;
            for (const marker of ['recall-at-start', 'handoff-at-end', 'pass-project', 'share-for-new-project'])
              expect(description, name).toContain(`[${marker}]`);
          }
          // Background synchronization may still settle; retry until both shares rank. A small bound keeps a broken
          // recall from using the whole test timeout, and the failure names the last answer.
          const result = yield* client
            .callTool({
              arguments: {project: 'demo', query: 'cache eviction contract', responseFormat: 'dual'},
              tool: recall,
            })
            .pipe(
              Effect.filterOrFail(
                called => resultUris(called).length === SHARES.length,
                called => RecallNotReady.make({content: JSON.stringify(called.content)}),
              ),
              Effect.retry({schedule: Schedule.spaced(Duration.seconds(1)), times: RECALL_ATTEMPTS - 1}),
              Effect.catchTag('RecallNotReady', error =>
                Effect.die(
                  new Error(
                    `recall_context did not rank both shares after ${RECALL_ATTEMPTS} attempts. Last result: ${error.content}\nServer stderr:\n${server.stderr.text}`,
                  ),
                ),
              ),
            );
          expect(result.isError).not.toBe(true);
          for (const share of SHARES)
            expect(resultUris(result)).toContain(`memories/shared/${share}/durable/projects/demo/${share}-cache.md`);
        }).pipe(
          provideTestLayer(
            // oxlint-disable-next-line effecttsgo/experimental-api-usage
            McpClient.layerHttp({
              headers: {authorization: `Bearer ${TOKEN}`},
              name: 'team-memory-integration',
              protocol: McpProtocol.v2026_07_28,
              url,
              version: '1.0.0',
            }).pipe(Layer.provide(FetchHttpClient.layer)),
          ),
        );
      }).pipe(provideTestLayer(ApplicationLayer)),
    120_000,
  );

  effectIt.live(
    'refuses remote durable writes without remoteWrites, and refuses a read-only bearer token',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-policy-'});
        const home = path.join(root, 'home');
        const user = USER;
        const writeToken = 'user-portal-secret';
        const readToken = 'common-portal-secret';
        const seed = 'The docs share records the cache eviction contract.';
        const refusedText = 'A remote durable note that must not land.';
        const acceptedText = 'The threadnote share accepts this durable note.';
        const git = (cwd: string, ...args: string[]) => runCommand('git', ['-C', cwd, ...args]);
        const identity = (cwd: string) =>
          Effect.andThen(
            git(cwd, 'config', 'user.email', 'writer@example.test'),
            git(cwd, 'config', 'user.name', 'Writer'),
          );
        const bareAndWorktree = (id: string, project: string, topic: string, text: string | undefined) =>
          Effect.gen(function* () {
            const bare = path.join(root, 'remote', `${id}.git`);
            yield* fs.makeDirectory(bare, {recursive: true});
            yield* git(bare, 'init', '--bare', '-b', 'main');
            const worktree = path.join(home, 'shared', id);
            yield* fs.makeDirectory(path.dirname(worktree), {recursive: true});
            yield* runCommand('git', ['clone', bare, worktree]);
            yield* identity(worktree);
            yield* fs.writeFileString(path.join(worktree, 'README.md'), `${id} share.\n`);
            if (text !== undefined) {
              const directory = path.join(worktree, 'durable', 'projects', project);
              yield* fs.makeDirectory(directory, {recursive: true});
              yield* fs.writeFileString(
                path.join(directory, `${topic}.md`),
                `MEMORY\nkind: durable\nstatus: active\nproject: ${project}\ntopic: ${topic}\n\n${text}\n`,
              );
              const stored = path.join(
                home,
                'data',
                'local',
                'user',
                user,
                'memories',
                'shared',
                id,
                'durable',
                'projects',
                project,
              );
              yield* fs.makeDirectory(stored, {recursive: true});
              yield* fs.writeFileString(
                path.join(stored, `${topic}.md`),
                `MEMORY\nkind: durable\nstatus: active\nproject: ${project}\ntopic: ${topic}\n\n${text}\n`,
              );
            }
            yield* git(worktree, 'add', '.');
            yield* git(worktree, 'commit', '-m', `seed ${id}`);
            yield* git(worktree, 'push', 'origin', 'HEAD:main');
            return {bare, worktree};
          });
        const docs = yield* bareAndWorktree('docs-desktop', 'docs', 'cache', seed);
        const threadnote = yield* bareAndWorktree('threadnote', 'threadnote', 'readme', undefined);
        const teams: Record<string, unknown> = {};
        for (const share of [
          {id: 'docs-desktop', ...docs},
          {id: 'threadnote', ...threadnote},
        ]) {
          teams[share.id] = {
            access: 'read-write',
            addedAt: '2026-12-01T00:00:00.000Z',
            gitdir: path.join(share.worktree, '.git'),
            name: share.id,
            remote: share.bare,
            worktree: share.worktree,
          };
        }
        yield* fs.makeDirectory(path.join(home, 'share'), {recursive: true});
        yield* fs.writeFileString(path.join(home, 'share', 'teams.json'), JSON.stringify({teams, version: 1}));
        yield* fs.writeFileString(path.join(root, 'user-portal'), `${writeToken}\n`);
        yield* fs.writeFileString(path.join(root, 'common-portal'), `${readToken}\n`);
        const configPath = path.join(root, 'config.json');
        yield* fs.writeFileString(
          configPath,
          JSON.stringify({
            bearerTokens: [
              {label: 'user-portal', tokenFile: 'user-portal'},
              {label: 'common-portal', tokenFile: 'common-portal', writes: false},
            ],
            objectStore: {directory: 'object-store'},
            shares: [
              {id: 'docs-desktop', remote: docs.bare, remoteWrites: false},
              {id: 'threadnote', remote: threadnote.bare, remoteWrites: true},
            ],
            version: 1,
          }),
        );
        const manifestPath = path.join(home, 'seed-manifest.yaml');
        yield* loadRecallIndexData(
          {account: 'local', agentContextHome: home, manifestPath, user},
          {includeInactive: false, validateNow: true},
        );
        const server = yield* startServer({configPath, home, manifestPath});
        const origin = EffectString.replace(/\/mcp$/u, '')(server.url);
        const meta = {
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': {name: 'policy-fixture', version: '1.0.0'},
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        };
        const execute = (token: string | undefined, target: string, body: unknown, method: string, name?: string) => {
          let request = HttpClientRequest.post(target).pipe(
            HttpClientRequest.setHeader('accept', 'application/json, text/event-stream'),
            HttpClientRequest.setHeader('content-type', 'application/json'),
            HttpClientRequest.setHeader('mcp-method', method),
            HttpClientRequest.setHeader('mcp-protocol-version', '2026-07-28'),
            HttpClientRequest.setHeader('x-forwarded-user-agent', 'policy-agent/1.0'),
            HttpClientRequest.bodyJsonUnsafe(body),
          );
          if (name !== undefined) request = request.pipe(HttpClientRequest.setHeader('mcp-name', name));
          if (token !== undefined)
            request = request.pipe(HttpClientRequest.setHeader('authorization', `Bearer ${token}`));
          return HttpClient.execute(request).pipe(provideTestLayer(FetchHttpClient.layer));
        };
        const recordOf = (value: unknown): Readonly<Record<string, unknown>> =>
          Predicate.isObject(value) ? value : {};
        const tool = (token: string, name: string, args: Readonly<Record<string, unknown>>) =>
          Effect.gen(function* () {
            const response = yield* execute(
              token,
              server.url,
              {id: 1, jsonrpc: '2.0', method: 'tools/call', params: {_meta: meta, arguments: args, name}},
              'tools/call',
              name,
            );
            const body = yield* response.text;
            const payload = recordOf(teamMemoryJsonRpc(body));
            const result = recordOf(payload.result);
            return {
              body,
              isError: result.isError === true,
              status: response.status,
              structured: recordOf(result.structuredContent),
              text: JSON.stringify(payload.result),
            };
          });
        const commits = (worktree: string) =>
          Effect.map(git(worktree, 'rev-list', '--count', 'HEAD'), result => Number(EffectString.trim(result.stdout)));
        const journalPath = path.join(home, ...TEAM_MEMORY_WRITE_JOURNAL_PATH);
        const journalText = () => fs.readFileString(journalPath).pipe(Effect.orElseSucceed(() => ''));
        const kindCount = (text: string, kind: string) =>
          EffectArray.filter(EffectString.split('\n')(text), line => {
            if (line.length === 0) return false;
            const parsed: unknown = JSON.parse(line);
            return Predicate.isObject(parsed) && parsed.kind === kind;
          }).length;
        yield* Effect.gen(function* () {
          for (;;) {
            const response = yield* HttpClient.execute(HttpClientRequest.get(`${origin}/readyz`)).pipe(
              provideTestLayer(FetchHttpClient.layer),
            );
            if (response.status === 200) return;
            yield* Effect.sleep(Duration.millis(100));
          }
        }).pipe(
          Effect.timeoutOrElse({
            duration: Duration.seconds(60),
            orElse: () =>
              Effect.die(
                new Error(`team memory server did not become ready:\n${server.stderr.text}\n${server.stdout.text}`),
              ),
          }),
        );

        const docsBefore = yield* commits(docs.worktree);
        const threadnoteBefore = yield* commits(threadnote.worktree);
        const journalBefore = yield* journalText();
        const refused = yield* tool(writeToken, 'remember_context', {
          kind: 'durable',
          project: 'docs',
          text: refusedText,
          topic: 'policy-note',
        });
        expect(refused.status, refused.body).toBe(200);
        expect(refused.isError).toBe(true);
        expect(refused.structured).toMatchObject({
          failureCode: 'share-read-only',
          retrySafe: false,
          share: 'docs-desktop',
        });
        expect(refused.text).toContain('docs-desktop');
        expect(yield* commits(docs.worktree)).toBe(docsBefore);
        expect(yield* commits(threadnote.worktree)).toBe(threadnoteBefore);
        expect(yield* journalText()).toBe(journalBefore);
        expect(yield* fs.exists(path.join(docs.worktree, 'durable', 'projects', 'docs', 'policy-note.md'))).toBe(false);
        expect(kindCount(yield* journalText(), 'durable')).toBe(kindCount(journalBefore, 'durable'));

        const seedUri = 'memories/shared/docs-desktop/durable/projects/docs/cache.md';
        const recalled = yield* Effect.gen(function* () {
          const called = yield* tool(writeToken, 'recall_context', {project: 'docs', query: 'cache eviction contract'});
          if (called.isError || !EffectString.includes(seedUri)(called.text))
            return yield* RecallNotReady.make({content: called.text});
          return called;
        }).pipe(
          Effect.retry({schedule: Schedule.spaced(Duration.seconds(1)), times: RECALL_ATTEMPTS - 1}),
          Effect.catchTag('RecallNotReady', error =>
            Effect.die(
              new Error(
                `recall_context did not rank the docs share after ${RECALL_ATTEMPTS} attempts. Last result: ${error.content}\n${server.stderr.text}`,
              ),
            ),
          ),
        );
        expect(recalled.isError).toBe(false);
        expect(recalled.text).toContain(seedUri);
        const read = yield* tool(writeToken, 'read_context', {
          uri: `threadnote://user/${user}/memories/shared/docs-desktop/durable/projects/docs/cache.md`,
        });
        expect(read.isError).toBe(false);
        expect(read.text).toContain(seed);
        const handoff = yield* tool(writeToken, 'remember_context', {
          kind: 'handoff',
          project: 'docs',
          text: 'task: policy handoff\nnext_step: keep the note in the final message',
          topic: 'policy-handoff',
        });
        expect(handoff.isError).toBe(false);
        expect(typeof handoff.structured.sequence).toBe('number');
        expect(yield* commits(docs.worktree)).toBe(docsBefore);

        const accepted = yield* tool(writeToken, 'remember_context', {
          kind: 'durable',
          project: 'threadnote',
          share: 'threadnote',
          text: acceptedText,
          topic: 'accepted-note',
        });
        expect(accepted.isError).toBe(false);
        expect(accepted.structured).toMatchObject({share: 'threadnote'});
        expect(yield* commits(threadnote.worktree)).toBe(threadnoteBefore + 1);
        expect(
          yield* fs.readFileString(
            path.join(threadnote.worktree, 'durable', 'projects', 'threadnote', 'accepted-note.md'),
          ),
        ).toContain(acceptedText);

        const afterWrite = yield* journalText();
        const threadnoteWritten = yield* commits(threadnote.worktree);
        const durableRefused = yield* tool(readToken, 'remember_context', {
          kind: 'durable',
          project: 'threadnote',
          share: 'threadnote',
          text: 'A read-only token must not store this.',
          topic: 'blocked-note',
        });
        const handoffRefused = yield* tool(readToken, 'remember_context', {
          kind: 'handoff',
          project: 'docs',
          text: 'task: blocked handoff\nnext_step: put it in the final message',
          topic: 'blocked-handoff',
        });
        for (const refusal of [durableRefused, handoffRefused]) {
          expect(refusal.isError).toBe(true);
          expect(refusal.structured).toMatchObject({failureCode: 'token-read-only', retrySafe: false});
        }
        expect(yield* journalText()).toBe(afterWrite);
        expect(yield* commits(threadnote.worktree)).toBe(threadnoteWritten);
        expect(
          yield* fs.exists(path.join(threadnote.worktree, 'durable', 'projects', 'threadnote', 'blocked-note.md')),
        ).toBe(false);
        const readOnlyRecall = yield* tool(readToken, 'recall_context', {project: 'docs', query: 'cache eviction'});
        expect(readOnlyRecall.isError).toBe(false);
        expect(readOnlyRecall.text).toContain('cache.md');

        const unknown = yield* execute(
          'unknown-token',
          server.url,
          {id: 1, jsonrpc: '2.0', method: 'tools/list', params: {_meta: meta}},
          'tools/list',
        );
        expect(unknown.status).toBe(401);

        const forwarded = yield* makeTeamMemoryForwarder(origin, 20_000).forward({
          body: JSON.stringify({
            id: 3,
            jsonrpc: '2.0',
            method: 'tools/call',
            params: {
              _meta: meta,
              arguments: {
                kind: 'durable',
                project: 'threadnote',
                share: 'threadnote',
                text: 'A forwarded read-only token must not store this.',
                topic: 'forwarded-note',
              },
              name: 'remember_context',
            },
          }),
          headers: {
            accept: 'application/json, text/event-stream',
            authorization: `Bearer ${readToken}`,
            'content-type': 'application/json',
            'mcp-method': 'tools/call',
            'mcp-name': 'remember_context',
            'mcp-protocol-version': '2026-07-28',
          },
        });
        expect(forwarded).toMatchObject({status: 200});
        if (forwarded !== undefined && forwarded !== 'answer-lost') {
          const payload: unknown = teamMemoryJsonRpc(forwarded.body);
          expect(JSON.stringify(payload)).toContain('token-read-only');
        }
        expect(yield* commits(threadnote.worktree)).toBe(threadnoteWritten);

        const rotated = 'rotated-user-portal-secret';
        yield* fs.writeFileString(path.join(root, 'user-portal'), `${rotated}\n`);
        yield* Effect.sleep(Duration.millis(1500));
        expect(
          (yield* execute(
            writeToken,
            server.url,
            {id: 1, jsonrpc: '2.0', method: 'tools/list', params: {_meta: meta}},
            'tools/list',
          )).status,
        ).toBe(401);
        expect(
          (yield* execute(
            rotated,
            server.url,
            {id: 1, jsonrpc: '2.0', method: 'tools/list', params: {_meta: meta}},
            'tools/list',
          )).status,
        ).toBe(200);

        const logs = `${server.stdout.text}\n${server.stderr.text}`;
        expect(logs).toContain('"principal":"gateway"');
        expect(logs).toContain('"token":"common-portal"');
        expect(logs).toContain('"token":"user-portal"');

        yield* fs.remove(path.join(root, 'common-portal'));
        yield* Effect.sleep(Duration.millis(1500));
        const readiness = yield* HttpClient.execute(HttpClientRequest.get(`${origin}/readyz`)).pipe(
          provideTestLayer(FetchHttpClient.layer),
        );
        expect(readiness.status).toBe(503);
        expect(JSON.parse(yield* readiness.text)).toEqual({reason: 'token-unavailable', status: 'not-ready'});
        expect(server.stderr.text).toContain('common-portal');
        expect(
          (yield* execute(
            rotated,
            server.url,
            {id: 1, jsonrpc: '2.0', method: 'tools/list', params: {_meta: meta}},
            'tools/list',
          )).status,
        ).toBe(200);
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );
});
