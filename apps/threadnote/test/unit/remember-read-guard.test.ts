import {describe, expect, it} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path, Schema} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {isJsonObject} from '@threadnote/platform/json';
import {createMemoryCodeCitation, MEMORY_SCHEMA_VERSION} from '@threadnote/memory/code/citation';
import {formatMemoryDocument, parseMemoryDocument} from '@threadnote/memory/document';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {EffectMcpServerAdapter, type McpCallToolResult} from '../../src/effect/ai/mcp.js';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {registerTools} from '../../src/mcp/server/index.js';
import {makeServedNotes} from '../../src/mcp/server/served_notes.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const CONFLICT = {isError: true, structuredContent: {failureCode: 'memory-conflict'}};

const decodePage = Schema.decodeUnknownEffect(
  Schema.Struct({
    nextOffsetBytes: Schema.optionalKey(Schema.Finite),
    sourceHash: Schema.String,
    totalBytes: Schema.Finite,
  }),
);
const NAMED_READ = Schema.fromJsonString(
  Schema.Struct({offsetBytes: Schema.optionalKey(Schema.Finite), uri: Schema.String}),
);

/** The read call in the text of a refusal, as an agent sends it. */
const namedRead = (refused: McpCallToolResult) => {
  const call = /read_context\((\{[^}]+\})\)/u.exec(
    EffectArray.join(
      EffectArray.map(refused.content, part => (part.type === 'text' ? part.text : '')),
      '',
    ),
  );
  const {uri, ...options} = Schema.decodeUnknownSync(NAMED_READ)(call?.[1]);
  return [uri, options] as const;
};

/** One home with two MCP servers, as two agents have them. */
const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-read-guard-'});
  const manifestPath = path.join(home, 'seed-manifest.yaml');
  yield* fs.writeFileString(manifestPath, 'version: 1\nprojects: []\n');
  const config: RuntimeConfig = {
    account: 'local',
    agentContextHome: home,
    agentId: 'test',
    codeGraph: 'off',
    manifestPath,
    user: 'tester',
  };
  const agent = () => {
    const server = new EffectMcpServerAdapter('threadnote-test', '0.0.0', '');
    registerTools(server, config, 'coding', {heartbeatMilliseconds: 1_000}, false);
    const save = (text: string, options: Readonly<Record<string, unknown>> = {}) =>
      server.invokeTool('remember_context', {project: 'demo', text, topic: 'plan', ...options});
    return {
      read: (uri: string, options: Readonly<Record<string, unknown>> = {}) =>
        Effect.map(server.invokeTool('read_context', {uri, ...options}), result => {
          expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
          return result.structuredContent;
        }),
      save,
      saved: (text: string, options: Readonly<Record<string, unknown>> = {}) =>
        Effect.map(save(text, options), result => {
          expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
          return JSON.stringify(result.content);
        }),
    };
  };
  const file = path.join(home, 'data/local/user/tester/memories/durable/projects/demo/plan.md');
  return {
    a: agent(),
    b: agent(),
    body: fs.readFileString(file),
    file,
    fs,
    uri: 'threadnote://user/tester/memories/durable/projects/demo/plan.md',
  };
});

describe('a replace after a read', () => {
  it.effect('is refused when another agent changed the note after the read, until the agent reads it again', () =>
    Effect.gen(function* () {
      const {a, b, body, uri} = yield* fixture;
      yield* a.saved('# Plan\n\nV1');
      yield* b.read(uri);
      yield* a.saved('# Plan\n\nV1 plus A', {replaceUri: uri});

      const refused = yield* b.save('V1 plus B', {replaceUri: uri});
      expect(refused).toMatchObject(CONFLICT);
      const structured = isJsonObject(refused.structuredContent) ? refused.structuredContent : {};
      expect(JSON.stringify(refused.content)).toContain(String(structured.contentHash));
      expect(yield* body).toContain('V1 plus A');

      yield* b.read(uri, {section: 'Plan'});
      expect(yield* b.save('V1 plus B', {replaceUri: uri})).toMatchObject(CONFLICT);
      yield* b.read(uri);
      yield* b.saved('V1 plus A plus B', {replaceUri: uri});
      // The own save counts as a read, and a repeated save still writes.
      expect(yield* b.saved('V1 plus A plus B', {replaceUri: uri})).not.toContain('already has this content');
      // The first agent knows its own text only.
      expect(yield* a.save('V1 plus A again', {replaceUri: uri})).toMatchObject(CONFLICT);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  it.effect('needs a complete read first, and the refusal names the call that makes the same save succeed', () =>
    Effect.gen(function* () {
      const {a, b, body, uri} = yield* fixture;
      yield* a.saved('# Plan\n\nV1');
      const stored = yield* body;
      yield* b.read(uri, {mode: 'outline'});
      yield* b.read(uri, {section: 'Plan'});
      const refused = yield* b.save('B', {replaceUri: uri});
      expect(refused).toMatchObject(CONFLICT);
      // The hash would let the agent skip the read.
      expect(refused.structuredContent).not.toHaveProperty('contentHash');
      expect(yield* body).toBe(stored);
      yield* b.read(...namedRead(refused));
      yield* b.saved('B', {replaceUri: uri});
      expect(yield* body).toContain('B');
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  it.effect('counts a long note as read after all its pages, and not after its last page only', () =>
    Effect.gen(function* () {
      const {a, b, body, uri} = yield* fixture;
      yield* a.saved(EffectString.repeat(7_000)('A line é.\n'));
      const [address, options] = namedRead(yield* b.save('B', {replaceUri: uri}));
      expect(options).toEqual({offsetBytes: 0});
      const {sourceHash, totalBytes} = yield* decodePage(yield* a.read(uri, {offsetBytes: 0, responseFormat: 'dual'}));
      yield* b.read(address, {offsetBytes: totalBytes - 1, sourceHash});
      for (let next: number | undefined = 0; next !== undefined;) {
        expect(yield* b.save('B', {replaceUri: uri})).toMatchObject(CONFLICT);
        const page: unknown = yield* b.read(address, {offsetBytes: next, responseFormat: 'dual', sourceHash});
        next = (yield* decodePage(page)).nextOffsetBytes;
      }
      yield* b.saved('B', {replaceUri: uri});
      expect(yield* body).not.toContain('A line');
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  it.effect('is not needed with the hash of the note, for the same text, or for an own note that moved', () =>
    Effect.gen(function* () {
      const {a, b, file, fs, uri} = yield* fixture;
      const {contentHash} = yield* Schema.decodeUnknownEffect(Schema.Struct({contentHash: Schema.String}))(
        (yield* a.save('V1')).structuredContent,
      );
      yield* b.saved('V2', {expectedContentHash: contentHash, replaceUri: uri});
      // This server knows only V1.
      yield* a.saved('V2', {replaceUri: uri});
      // A publish moves a note in this way.
      yield* fs.rename(file, EffectString.replace('plan.md', 'moved.md')(file));
      yield* b.saved('V3', {replaceUri: EffectString.replace('plan.md', 'moved.md')(uri)});
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  it.effect('follows a note that was read with its identity address and moved then', () =>
    Effect.gen(function* () {
      const {a, b, body, uri} = yield* fixture;
      yield* a.saved('V1');
      const alias = `threadnote://memory/${parseMemoryDocument(uri, yield* body)?.metadata.memoryId}`;
      yield* b.read(alias);
      yield* a.saved('V2', {replaceUri: uri, topic: 'moved'});
      expect(yield* b.save('V1 plus B', {replaceUri: alias, topic: 'moved'})).toMatchObject(CONFLICT);
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );

  it.effect('sees a hand edit, but not the code references that Threadnote adds later', () =>
    Effect.gen(function* () {
      const {a, body, file, fs, uri} = yield* fixture;
      yield* a.saved('V1');
      const record = parseMemoryDocument(uri, yield* body)!;
      const citation = createMemoryCodeCitation({
        extractorSet: 'native-code-graph-13',
        fileContentHash: {algorithm: 'sha256', value: EffectString.repeat(64)('a')},
        path: 'src/plan.ts',
        repositoryId: EffectString.repeat(64)('b'),
        repositoryIdentityKind: 'remote',
        sourceCommit: EffectString.repeat(40)('c'),
        sourceDirty: false,
        sourceSnapshotId: `cgsn_${EffectString.repeat(40)('d')}`,
        target: {kind: 'file'},
        version: 1,
      });
      yield* fs.writeFileString(
        file,
        formatMemoryDocument(
          'MEMORY',
          {...record.metadata, codeCitations: [citation], schemaVersion: MEMORY_SCHEMA_VERSION},
          record.body,
        ),
      );
      expect(parseMemoryDocument(uri, yield* body)?.metadata.codeCitations).toHaveLength(1);
      yield* a.saved('V2', {replaceUri: uri});

      yield* fs.writeFileString(file, `${yield* body}\nA line that the user added.\n`);
      expect(yield* a.save('V3', {replaceUri: uri})).toMatchObject(CONFLICT);
      expect(yield* body).toContain('A line that the user added.');
    }).pipe(TestClock.withLive, provideTestLayer(ApplicationLayer)),
  );
});

describe('the served notes', () => {
  it('keep a limited number of addresses and drop the oldest', () => {
    const notes = makeServedNotes();
    const uris = EffectArray.makeBy(501, index => `threadnote://user/tester/memories/durable/n${index}.md`);
    for (const uri of uris) notes.set([uri], 'hash');
    expect(notes.forWrite([uris[0]]).expected).toBeUndefined();
    expect(notes.forWrite([uris[1]]).expected).toBe('hash');
    expect(notes.forWrite([uris[500]]).expected).toBe('hash');
  });

  it('know a verified save of the handoff worker, and keep the old hash until then', () => {
    const uri = 'threadnote://user/tester/memories/handoffs/active/demo/plan.md';
    const notes = makeServedNotes();
    const result = (structuredContent: Record<string, unknown>) => ({content: [], structuredContent});
    notes.set([uri], 'read');
    notes.recordWorkerSave(result({memoryUri: uri, operationId: 'one', state: 'pending'}), uri);
    expect(notes.forWrite([uri]).expected).toBe('read');
    const complete = {contentHash: 'saved', memoryUri: uri, state: 'complete'};
    // The agent never saw the text of an operation of another server.
    notes.recordWorkerStatus(result({...complete, operationId: 'other'}));
    expect(notes.forWrite([uri]).expected).toBe('read');
    notes.recordWorkerStatus(result({...complete, operationId: 'one'}));
    expect(notes.forWrite([uri]).expected).toBe('saved');
  });
});
