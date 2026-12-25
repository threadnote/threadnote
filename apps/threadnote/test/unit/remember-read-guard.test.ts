import {describe, expect, it} from '@effect/vitest';
import {Array as EffectArray, Effect, FileSystem, Path} from 'effect';
import * as EffectString from 'effect/String';
import {TestClock} from 'effect/testing';
import {isJsonObject} from '@threadnote/platform/json';
import {createMemoryCodeCitation, MEMORY_SCHEMA_VERSION} from '@threadnote/memory/code/citation';
import {formatMemoryDocument, parseMemoryDocument} from '@threadnote/memory/document';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {EffectMcpServerAdapter} from '../../src/effect/ai/mcp.js';
import {ApplicationLayer} from '../../src/effect/runtime.js';
import {registerTools} from '../../src/mcp/server/index.js';
import {makeServedNotes} from '../../src/mcp/server/served_notes.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

const CONFLICT = {isError: true, structuredContent: {failureCode: 'memory-conflict'}};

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
        Effect.map(server.invokeTool('read_context', {uri, ...options}), result =>
          expect(result.isError, JSON.stringify(result.content)).not.toBe(true),
        ),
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

  it.effect('counts only a complete read, and does not stop an agent that read nothing', () =>
    Effect.gen(function* () {
      const {a, b, body, uri} = yield* fixture;
      yield* a.saved('# Plan\n\nV1');
      yield* b.read(uri, {mode: 'outline'});
      yield* a.saved('# Plan\n\nV2', {replaceUri: uri});
      yield* b.saved('B without a read', {replaceUri: uri});
      expect(yield* body).toContain('B without a read');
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
