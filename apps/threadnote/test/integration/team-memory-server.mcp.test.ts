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
import {TEAM_MEMORY_WRITE_JOURNAL_PATH} from '@threadnote/threadnote/team_memory_server/write_journal';
import {runCommand} from '@threadnote/threadnote/utils';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {
  gitIn,
  makeBareShareRemote,
  startTestIssuer,
  TEST_CHALLENGE,
  teamMemoryJsonRpc,
} from '../helpers/team-memory-server.js';

const TOKEN = 'integration-gateway-token';
const USER = 'team-memory-user';
const SHARES = ['docs', 'mobile'] as const;
class RecallNotReady extends Schema.TaggedError<RecallNotReady, {readonly brand: unique symbol}>()('RecallNotReady', {
  content: Schema.String,
}) {}

const RECALL_ATTEMPTS = 10;
const CONTRACT_MARKERS = [
  'recall-at-start',
  'recall-on-new-area',
  'recall-before-decision',
  'save-decisions',
  'handoff-at-end',
  'pass-project',
  'share-for-new-project',
] as const;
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
const startServer = Effect.fnUntraced(function* (
  fixture: {configPath: string; home: string; manifestPath: string},
  environment: Readonly<Record<string, string>> = {},
) {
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
            ...environment,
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

const recordOf = (value: unknown): Readonly<Record<string, unknown>> => (Predicate.isObject(value) ? value : {});

/** One stateless tool call with a bearer token. */
const callTool = (url: string, token: string, name: string, args: Readonly<Record<string, unknown>>) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.execute(
      HttpClientRequest.post(url).pipe(
        HttpClientRequest.setHeader('accept', 'application/json, text/event-stream'),
        HttpClientRequest.setHeader('content-type', 'application/json'),
        HttpClientRequest.setHeader('mcp-method', 'tools/call'),
        HttpClientRequest.setHeader('mcp-name', name),
        HttpClientRequest.setHeader('mcp-protocol-version', '2026-07-28'),
        HttpClientRequest.setHeader('x-forwarded-user-agent', 'policy-agent/1.0'),
        HttpClientRequest.setHeader('authorization', `Bearer ${token}`),
        HttpClientRequest.bodyJsonUnsafe({
          id: 1,
          jsonrpc: '2.0',
          method: 'tools/call',
          params: {
            _meta: {
              'io.modelcontextprotocol/clientCapabilities': {},
              'io.modelcontextprotocol/clientInfo': {name: 'policy-fixture', version: '1.0.0'},
              'io.modelcontextprotocol/protocolVersion': '2026-07-28',
            },
            arguments: args,
            name,
          },
        }),
      ),
    ).pipe(provideTestLayer(FetchHttpClient.layer));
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

/** Waits until `/readyz` answers 200, at most 60 seconds. */
const awaitReady = (server: Effect.Success<ReturnType<typeof startServer>>) =>
  Effect.gen(function* () {
    const origin = EffectString.replace(/\/mcp$/u, '')(server.url);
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
        Effect.die(new Error(`team memory server did not become ready:\n${server.stderr.text}\n${server.stdout.text}`)),
    }),
  );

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

        // A host that shows the server instructions gives the model the same contract.
        const initialized = yield* HttpClient.execute(
          HttpClientRequest.post(url).pipe(
            HttpClientRequest.setHeader('accept', 'application/json, text/event-stream'),
            HttpClientRequest.setHeader('authorization', `Bearer ${TOKEN}`),
            HttpClientRequest.bodyJsonUnsafe({
              id: 1,
              jsonrpc: '2.0',
              method: 'initialize',
              params: {
                capabilities: {},
                clientInfo: {name: 'instructions-fixture', version: '1.0.0'},
                protocolVersion: '2025-06-18',
              },
            }),
          ),
        ).pipe(provideTestLayer(FetchHttpClient.layer));
        const {instructions} = recordOf(recordOf(teamMemoryJsonRpc(yield* initialized.text)).result);
        for (const marker of CONTRACT_MARKERS) expect(instructions).toContain(`[${marker}]`);
        expect(instructions).toMatch(/never store\b.*\bsecrets\b/iu);

        yield* Effect.gen(function* () {
          // oxlint-disable-next-line effecttsgo/experimental-api-usage
          const client = yield* McpClient.McpClient;
          const tools = yield* client.listTools();
          expect(EffectArray.map(tools, tool => tool.name).sort()).toEqual([...TEAM_MEMORY_TOOL_NAMES].sort());
          const recall = Option.getOrThrow(EffectArray.findFirst(tools, tool => tool.name === 'recall_context'));
          // The minimum agent contract: an agent without a skill reads it from the tool list.
          for (const name of ['recall_context', 'remember_context']) {
            const description = Option.getOrThrow(EffectArray.findFirst(tools, tool => tool.name === name)).description;
            for (const marker of CONTRACT_MARKERS) expect(description, name).toContain(`[${marker}]`);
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
        const tool = (token: string, name: string, args: Readonly<Record<string, unknown>>) =>
          callTool(server.url, token, name, args);
        const commits = (worktree: string) =>
          Effect.map(git(worktree, 'rev-list', '--count', 'HEAD'), result => Number(EffectString.trim(result.stdout)));
        const journalPath = path.join(home, ...TEAM_MEMORY_WRITE_JOURNAL_PATH);
        const journalText = () => fs.readFileString(journalPath).pipe(Effect.orElseSucceed(() => ''));
        const journalRecords = (text: string) =>
          EffectArray.join(
            EffectArray.filter(EffectString.split('\n')(text), line => {
              if (line.length === 0) return false;
              const parsed: unknown = JSON.parse(line);
              return !(Predicate.isObject(parsed) && parsed.type === 'pushed');
            }),
            '\n',
          );
        const kindCount = (text: string, kind: string) =>
          EffectArray.filter(EffectString.split('\n')(text), line => {
            if (line.length === 0) return false;
            const parsed: unknown = JSON.parse(line);
            return Predicate.isObject(parsed) && parsed.kind === kind;
          }).length;
        yield* awaitReady(server);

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
        const journalAfterRefusal = yield* journalText();
        expect(journalRecords(journalAfterRefusal)).toBe(journalRecords(journalBefore));
        expect(journalAfterRefusal).not.toContain('policy-note');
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
        expect(durableRefused.isError).toBe(true);
        expect(durableRefused.structured).toMatchObject({
          failureCode: 'token-read-only',
          retrySafe: false,
          share: 'threadnote',
        });
        expect(durableRefused.text).toContain('Put the content in your final message');
        expect(handoffRefused.isError).toBe(true);
        expect(handoffRefused.structured).toMatchObject({failureCode: 'token-read-only', retrySafe: false});
        expect(handoffRefused.structured.share).toBeUndefined();
        expect(handoffRefused.text).toContain('Put the handoff in your final message');
        const journalAfterReadOnly = yield* journalText();
        expect(journalRecords(journalAfterReadOnly)).toBe(journalRecords(afterWrite));
        expect(journalAfterReadOnly).not.toContain('blocked-note');
        expect(journalAfterReadOnly).not.toContain('blocked-handoff');
        expect(yield* commits(threadnote.worktree)).toBe(threadnoteWritten);
        expect(
          yield* fs.exists(path.join(threadnote.worktree, 'durable', 'projects', 'threadnote', 'blocked-note.md')),
        ).toBe(false);
        const readOnlyRecall = yield* tool(readToken, 'recall_context', {project: 'docs', query: 'cache eviction'});
        expect(readOnlyRecall.isError).toBe(false);
        expect(readOnlyRecall.text).toContain('cache.md');
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );

  effectIt.live(
    'refuses a durable write over the share write rate with a retryable busy and writes nothing',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-rate-'});
        const home = path.join(root, 'home');
        const shares = yield* Effect.forEach(SHARES, id =>
          Effect.map(makeBareShareRemote(root, id, memoryDocument(id)), remote => ({id, remote, remoteWrites: true})),
        );
        yield* fs.makeDirectory(home, {recursive: true});
        yield* fs.writeFileString(path.join(root, 'token'), `${TOKEN}\n`);
        const configPath = path.join(root, 'config.json');
        yield* fs.writeFileString(
          configPath,
          JSON.stringify({
            bearerTokenFile: 'token',
            // One token per minute: the bucket stays empty for the rest of the test.
            limits: {durableWriteBurst: 2, durableWritesPerMinute: 1},
            objectStore: {directory: 'object-store'},
            shares,
            version: 1,
          }),
        );
        const manifestPath = path.join(home, 'seed-manifest.yaml');
        yield* loadRecallIndexData(
          {account: 'local', agentContextHome: home, manifestPath, user: USER},
          {includeInactive: false, validateNow: true},
        );
        const server = yield* startServer({configPath, home, manifestPath});
        yield* awaitReady(server);
        const durable = (share: string, topic: string) =>
          callTool(server.url, TOKEN, 'remember_context', {
            kind: 'durable',
            project: 'demo',
            share,
            text: `The ${topic} note of the write rate test.`,
            topic,
          });
        const worktree = path.join(home, 'share', 'worktrees', 'docs');
        const head = gitIn(worktree, 'rev-parse', 'HEAD');

        for (const topic of ['rate-one', 'rate-two']) {
          const stored = yield* durable('docs', topic);
          expect(stored.isError, stored.body).toBe(false);
        }
        const headBefore = yield* head;
        const refused = yield* durable('docs', 'rate-three');
        expect(refused.isError, refused.body).toBe(true);
        expect(refused.structured).toMatchObject({
          failureCode: 'busy',
          retrySafe: true,
          share: 'docs',
          state: 'failed',
        });
        expect(refused.structured.retryAfterMs).toBeGreaterThan(0);
        expect(refused.structured.retryAfterMs).toBeLessThanOrEqual(60_000);
        expect(refused.text).toContain('Nothing was written');

        // The empty docs bucket limits neither another share nor a handoff, which get the next two sequences.
        const other = yield* durable('mobile', 'rate-other');
        expect(other.isError, other.body).toBe(false);
        const handoff = yield* callTool(server.url, TOKEN, 'remember_context', {
          kind: 'handoff',
          project: 'demo',
          text: 'task: write rate\nnext_step: wait for the next token',
          topic: 'rate-handoff',
        });
        expect(handoff.isError, handoff.body).toBe(false);

        expect(yield* head).toBe(headBefore);
        // No store file, worktree file, journal entry, or change-feed record names the refused memory. The feed has
        // passed the refused write once it holds the handoff after it.
        const filesNaming = (directory: string, topic: string) =>
          Effect.gen(function* () {
            const files = yield* fs.readDirectory(directory, {recursive: true});
            const named = yield* Effect.filter(files, file =>
              EffectString.includes(topic)(file)
                ? Effect.succeed(true)
                : fs.readFileString(path.join(directory, file)).pipe(
                    Effect.map(EffectString.includes(topic)),
                    Effect.orElseSucceed(() => false),
                  ),
            );
            return named;
          });
        const objects = path.join(root, 'object-store');
        yield* Effect.gen(function* () {
          while ((yield* filesNaming(objects, 'rate-handoff')).length === 0) yield* Effect.sleep(Duration.millis(100));
        }).pipe(
          Effect.timeoutOrElse({
            duration: Duration.seconds(30),
            orElse: () => Effect.die(new Error(`The change feed did not upload the handoff:\n${server.stderr.text}`)),
          }),
        );
        expect(yield* filesNaming(objects, 'rate-three')).toEqual([]);
        const journal = yield* fs.readFileString(path.join(home, ...TEAM_MEMORY_WRITE_JOURNAL_PATH));
        expect(journal).toContain('rate-two');
        expect(journal).not.toContain('rate-three');
        for (const directory of [path.join(home, 'data'), worktree]) {
          expect(yield* filesNaming(directory, 'rate-two')).not.toEqual([]);
          expect(yield* filesNaming(directory, 'rate-three')).toEqual([]);
        }
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );

  effectIt.live(
    'serves two people by their rights, and stores and logs only the label of a person',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'team-memory-people-'});
        const home = path.join(root, 'home');
        const shares = yield* Effect.forEach(SHARES, id =>
          Effect.map(makeBareShareRemote(root, id, memoryDocument(id)), remote => ({id, remote, remoteWrites: true})),
        );
        yield* fs.makeDirectory(home, {recursive: true});
        yield* fs.writeFileString(path.join(root, 'token'), `${TOKEN}\n`);
        const issuer = yield* startTestIssuer();
        const configPath = path.join(root, 'config.json');
        yield* fs.writeFileString(
          configPath,
          JSON.stringify({
            bearerTokenFile: 'token',
            identity: issuer.identity,
            objectStore: {directory: 'object-store'},
            people: [
              {handoffs: 'write', label: 'alice', shares: {docs: 'write'}, subject: 'idp|alice-subject'},
              {label: 'bob', shares: {mobile: 'read'}, subject: 'idp|bob-subject'},
            ],
            shares,
            version: 1,
          }),
        );
        const manifestPath = path.join(home, 'seed-manifest.yaml');
        yield* loadRecallIndexData(
          {account: 'local', agentContextHome: home, manifestPath, user: USER},
          {includeInactive: false, validateNow: true},
        );
        // The issuer of this test has http addresses, which the server accepts only with the test variable.
        const refusedStart = yield* Effect.exit(Effect.scoped(startServer({configPath, home, manifestPath})));
        expect(String(refusedStart)).toContain('must be an https URL');
        const variable = 'THREADNOTE_TEAM_MEMORY_ALLOW_HTTP_IDENTITY';
        const server = yield* startServer({configPath, home, manifestPath}, {[variable]: '1'});
        yield* awaitReady(server);
        expect(server.stderr.text).toContain(`${variable}=1`);

        const alice = yield* issuer.token('idp|alice-subject');
        const bob = yield* issuer.token('idp|bob-subject');
        const written = yield* callTool(server.url, alice, 'remember_context', {
          kind: 'durable',
          project: 'demo',
          share: 'docs',
          text: 'The docs cache evicts entries after ten minutes.',
          topic: 'cache-time',
        });
        expect(written.isError, written.body).toBe(false);
        const handoff = yield* callTool(server.url, alice, 'remember_context', {
          kind: 'handoff',
          project: 'demo',
          text: 'task: cache time\nnext_step: measure it',
          topic: 'cache-work',
        });
        expect(handoff.isError, handoff.body).toBe(false);
        const query = {handoffScope: 'cache-work', project: 'demo', query: 'cache evicts entries ten minutes'};
        const ofAlice = yield* callTool(server.url, alice, 'recall_context', query);
        expect(ofAlice.text).toContain('cache-time.md');
        expect(ofAlice.text).not.toContain('shared/mobile');
        const ofBob = yield* callTool(server.url, bob, 'recall_context', query);
        expect(ofBob.text).not.toMatch(/cache-time|shared\/docs|handoffs/u);
        for (const uri of [written.structured.memoryUri, handoff.structured.memoryUri])
          expect((yield* callTool(server.url, bob, 'read_context', {uri})).isError).toBe(true);
        for (const {structured} of [written, handoff]) {
          const status = yield* callTool(server.url, bob, 'memory_write_status', {operationId: structured.operationId});
          expect(status.structured.failureCode).toBe('unknown-operation');
        }
        const group = yield* callTool(server.url, TOKEN, 'recall_context', {
          ...query,
          query: 'cache eviction contract',
        });
        expect(group.text).toContain('shared/mobile');

        const get = (pathname: string, token: string) =>
          HttpClient.execute(
            HttpClientRequest.get(`${EffectString.replace(/\/mcp$/u, '')(server.url)}${pathname}`).pipe(
              HttpClientRequest.setHeader('authorization', `Bearer ${token}`),
            ),
          ).pipe(provideTestLayer(FetchHttpClient.layer));
        for (const pathname of ['/metrics', '/healthz/shares'])
          expect((yield* get(pathname, bob)).status, pathname).toBe(403);
        const refused = yield* get('/metrics', 'wrong-token');
        expect(refused.headers['www-authenticate']).toBe(TEST_CHALLENGE);
        const metrics = yield* (yield* get('/metrics', TOKEN)).text;

        // The memory has the label. No file of the server, log line or metric has a subject, an email or a token.
        const objects = path.join(root, 'object-store');
        const contents = Effect.forEach([home, objects, path.join(root, 'remote')], directory =>
          Effect.gen(function* () {
            const texts: string[] = [];
            for (const entry of yield* fs.readDirectory(directory, {recursive: true})) {
              const text = yield* fs.readFileString(path.join(directory, entry)).pipe(Effect.option);
              if (Option.isSome(text)) texts.push(text.value);
            }
            return EffectArray.join(texts, '\n');
          }),
        );
        yield* Effect.gen(function* () {
          while (!EffectString.includes('cache-work')((yield* contents)[1] ?? ''))
            yield* Effect.sleep(Duration.millis(100));
        }).pipe(
          Effect.timeoutOrElse({
            duration: Duration.seconds(30),
            orElse: () => Effect.die(new Error(`The change feed did not upload the handoff:\n${server.stderr.text}`)),
          }),
        );
        const stored = EffectArray.join(yield* contents, '\n');
        expect(stored).toContain('source_agent_client: person:alice;unverified:policy-agent/1.0');
        const logs = `${server.stdout.text}\n${server.stderr.text}`;
        expect(logs).toContain('"token":"bob"');
        for (const secret of ['idp|alice-subject', 'idp|bob-subject', 'mail.example.test', alice, bob])
          for (const text of [stored, logs, metrics])
            expect(EffectString.includes(secret)(text), EffectString.slice(0, 20)(secret)).toBe(false);
        expect(metrics).not.toMatch(/alice|bob/u);
      }).pipe(provideTestLayer(ApplicationLayer)),
    180_000,
  );
});
