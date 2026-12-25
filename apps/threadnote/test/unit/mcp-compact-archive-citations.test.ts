import {Array as EffectArray} from 'effect';
import {expect, it} from '@effect/vitest';
import {Effect, FileSystem, Option, Path} from 'effect';
import {describe} from 'vitest';
import {ResourceIoFailed, ResourceStore} from '@threadnote/store/resource-store';
import {EffectMcpServerRegistry} from '@threadnote/threadnote/effect/ai/mcp';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import type {ArchiveAction} from '@threadnote/memory/hygiene';
import {errorMessage} from '@threadnote/platform/errors';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {runCompact} from '@threadnote/threadnote/memory/commands';
import {
  archiveMemoryForCompact,
  registerCompactTool,
  resourceStoreLocation,
} from '@threadnote/threadnote/mcp/server/memory';
import {
  createMemoryCodeCitation,
  MEMORY_SCHEMA_VERSION,
  MAX_SUPPORTED_MEMORY_SCHEMA_VERSION,
} from '@threadnote/memory/code/citation';
import {formatMemoryDocument, parseMemoryDocument} from '@threadnote/memory/document';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {provideTestLayer} from '../helpers/effect-layer.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

describe('MCP compact archive citation persistence', () => {
  it.effect('retains valid schema-v4 citation and source provenance as archive metadata', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const {config, location, store} = yield* compactArchiveFixture();
        const sourceUri = compactSourceUri('valid-citation');
        const citation = compactArchiveCitation();
        const original = formatMemoryDocument(
          'MEMORY',
          {
            createdAt: '2026-08-25T20:00:00.000Z',
            codeCitations: [citation],
            evidence: ['threadnote://memory/tn_compact_evidence'],
            kind: 'handoff',
            memoryId: 'tn_compact_source',
            project: 'threadnote',
            references: ['threadnote://memory/tn_compact_reference'],
            relations: [{type: 'evidence_for', uri: 'threadnote://memory/tn_compact_target'}],
            schemaVersion: MEMORY_SCHEMA_VERSION,
            sourceAgentClient: 'codex',
            sourceCommit: citation.sourceCommit,
            sourceObservedAt: '2026-08-26T20:00:00.000Z',
            status: 'active',
            supersedes: 'threadnote://memory/tn_compact_history',
            timestamp: '2026-08-26T20:00:00.000Z',
            topic: 'valid-citation',
          },
          'Compact must retain the precise evidence when archiving this handoff.',
        );
        yield* store.write(location, sourceUri, original, {mode: 'create'});

        const result = yield* archiveMemoryForCompact(config, compactArchiveAction(sourceUri, original));

        expect(result.isError).not.toBe(true);
        expect(Option.isNone(yield* Effect.option(store.stat(location, sourceUri)))).toBe(true);
        const entries = yield* store.list(location, 'threadnote://user/tester/memories/handoffs/archived/threadnote', {
          recursive: true,
        });
        expect(entries).toHaveLength(1);
        const archivedContent = yield* store.read(location, entries[0].uri);
        const archived = parseMemoryDocument(entries[0].uri, archivedContent);
        expect(archived?.metadata).toMatchObject({
          archivedFrom: sourceUri,
          codeCitations: [citation],
          createdAt: '2026-08-25T20:00:00.000Z',
          evidence: ['threadnote://memory/tn_compact_evidence'],
          memoryId: 'tn_compact_source',
          references: ['threadnote://memory/tn_compact_reference'],
          relations: [{type: 'evidence_for', uri: 'threadnote://memory/tn_compact_target'}],
          schemaVersion: MEMORY_SCHEMA_VERSION,
          sourceCommit: citation.sourceCommit,
          sourceObservedAt: '2026-08-26T20:00:00.000Z',
          status: 'archived',
          supersedes: 'threadnote://memory/tn_compact_history',
          visibility: 'personal',
        });
        expect(archived?.metadata.citationErrors).toBeUndefined();
        expect(archived?.body).toBe(
          EffectArray.join(
            [
              'Archived original Threadnote memory.',
              '',
              'Compact must retain the precise evidence when archiving this handoff.',
            ],
            '\n',
          ),
        );
        expect(archived?.body).not.toContain(citation.id);
        expect(archived?.body).not.toContain(citation.fileContentHash.value);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('keeps canonical and indented future-schema sources intact', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const {config, location, store} = yield* compactArchiveFixture();
        const futureSchemaLines = [
          `schema_version: ${MAX_SUPPORTED_MEMORY_SCHEMA_VERSION + 1}`,
          `  schema_version: ${MAX_SUPPORTED_MEMORY_SCHEMA_VERSION + 1}`,
        ];

        for (const [index, schemaLine] of futureSchemaLines.entries()) {
          const sourceUri = compactSourceUri(`future-schema-${index}`);
          const original = compactRawMemory(`future-schema-${index}`, schemaLine);
          yield* store.write(location, sourceUri, original, {mode: 'create'});

          const result = yield* archiveMemoryForCompact(config, compactArchiveAction(sourceUri, original));
          const text = EffectArray.join(
            EffectArray.map(result.content, item => (item.type === 'text' ? item.text : '')),
            '\n',
          );

          expect(result.isError).toBe(true);
          expect(text).toContain('newer than supported');
          expect(yield* store.read(location, sourceUri)).toBe(original);
        }

        const archived = yield* store
          .list(location, 'threadnote://user/tester/memories/handoffs/archived/threadnote', {recursive: true})
          .pipe(Effect.catchTag('ResourceNotFound', () => Effect.succeed([])));
        expect(archived).toEqual([]);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('keeps a malformed-citation source intact instead of demoting its citation to prose', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const {config, location, store} = yield* compactArchiveFixture();
        const sourceUri = compactSourceUri('malformed-citation');
        const original = compactRawMemory(
          'malformed-citation',
          `schema_version: ${MEMORY_SCHEMA_VERSION}`,
          'code_citation: {not-json}',
        );
        yield* store.write(location, sourceUri, original, {mode: 'create'});

        const result = yield* archiveMemoryForCompact(config, compactArchiveAction(sourceUri, original));
        const text = EffectArray.join(
          EffectArray.map(result.content, item => (item.type === 'text' ? item.text : '')),
          '\n',
        );

        expect(result.isError).toBe(true);
        expect(text).toContain('malformed code citation metadata (invalid-json)');
        expect(yield* store.read(location, sourceUri)).toBe(original);
        const archived = yield* store
          .list(location, 'threadnote://user/tester/memories/handoffs/archived/threadnote', {recursive: true})
          .pipe(Effect.catchTag('ResourceNotFound', () => Effect.succeed([])));
        expect(archived).toEqual([]);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('archives the later notes after a refusal and names each note that stays', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const {config, location, store} = yield* compactArchiveFixture();
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const [linked, held, archivable] = EffectArray.map(['a-linked', 'b-held', 'c-archivable'], compactSourceUri);
        for (const topic of ['b-held', 'c-archivable'])
          yield* store.write(location, compactSourceUri(topic), compactRawMemory(topic), {mode: 'create'});
        // The store refuses a symbolic link, but the scan for the plan reads it.
        const linkTarget = path.join(config.agentContextHome, 'linked.md');
        yield* fs.writeFileString(linkTarget, compactRawMemory('a-linked'));
        const notes = path.join('user', 'tester', 'memories', 'handoffs', 'active', 'threadnote');
        yield* fs.symlink(linkTarget, path.join(config.agentContextHome, 'data', 'local', notes, 'a-linked.md'));
        const refusing = ResourceStore.of({
          ...store,
          remove: (target, uri, options) =>
            uri === held
              ? Effect.fail(ResourceIoFailed.make({cause: 'test', message: 'No removal.', operation: 'remove', uri}))
              : store.remove(target, uri, options),
        });
        const server = new EffectMcpServerRegistry();
        registerCompactTool(server, config);
        const compact = () =>
          server.invokeTool('compact_context', {apply: true, project: 'threadnote'}).pipe(
            Effect.provideService(ResourceStore, refusing),
            Effect.map(result => {
              const text = EffectArray.join(
                EffectArray.map(result.content, item => (item.type === 'text' ? item.text : '')),
                '\n',
              );
              const [before, failed = ''] = Effect2.pipe(text, EffectString.split('Failed archives:'));
              const [, applied = ''] = Effect2.pipe(before, EffectString.split('Applied actions:'));
              return {applied, failed, isError: result.isError};
            }),
          );

        const first = yield* compact();
        expect(first.isError).toBe(false);
        expect(first.applied).toContain(archivable);
        expect(first.applied).not.toContain(linked);
        expect(first.applied).not.toContain(held);
        expect(first.failed).toContain(`${linked}: Symbolic links or path aliases are not allowed.`);
        expect(first.failed).toContain(`${held}: No removal.`);
        expect(first.failed).not.toContain(archivable);
        expect(Option.isNone(yield* Effect.option(store.stat(location, archivable)))).toBe(true);
        expect(yield* store.read(location, held)).toBe(compactRawMemory('b-held'));

        const second = yield* compact();
        expect(second.isError).toBe(true);
        expect(EffectString.trim(second.applied)).toBe('');
        expect(second.failed).toContain(linked);
        expect(second.failed).toContain(held);

        const later = compactSourceUri('d-later');
        yield* store.write(location, later, compactRawMemory('d-later'), {mode: 'create'});
        const command = yield* captureConsole(
          runCompact(config, {apply: true, project: 'threadnote'}).pipe(
            Effect.provideService(ResourceStore, refusing),
            Effect.flip,
            Effect.map(errorMessage),
          ),
        );
        expect(command.value).toMatch(/^Archived 1 of 3 notes\.\nFailed archives:\n/u);
        expect(command.value).toContain(`- ${linked}: Symbolic links or path aliases are not allowed.`);
        expect(command.value).toContain(`- ${held}: No removal.`);
        expect(command.value).not.toContain(later);
        expect(command.output).toContain(`Archived original memory: ${later}`);
        expect(Option.isNone(yield* Effect.option(store.stat(location, later)))).toBe(true);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );
});

const compactArchiveFixture = Effect.fn('test.compactArchiveFixture')(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-mcp-compact-archive-'});
  const config: RuntimeConfig = {
    account: 'local',
    agentContextHome: home,
    agentId: 'threadnote',
    manifestPath: path.join(home, 'seed-manifest.yaml'),
    user: 'tester',
  };
  return {config, location: resourceStoreLocation(config), store: yield* ResourceStore};
});

function compactArchiveAction(uri: string, expectedContent: string): ArchiveAction {
  return {
    expectedContent,
    kind: 'handoff',
    project: 'threadnote',
    reason: 'older handoff for threadnote',
    sourceUris: [uri],
    topic: Effect2.pipe(Effect2.pipe(uri, EffectString.split('/')).at(-1), effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.replace(/\.md$/u, '')),
    ),
    uri,
  };
}

function compactSourceUri(topic: string): string {
  return `threadnote://user/tester/memories/handoffs/active/threadnote/${topic}.md`;
}

function compactRawMemory(topic: string, ...extraHeaderLines: readonly string[]): string {
  return EffectArray.join(
    [
      'MEMORY',
      'kind: handoff',
      'status: active',
      'project: threadnote',
      `topic: ${topic}`,
      'source_agent_client: codex',
      'timestamp: 2026-08-26T20:00:00.000Z',
      ...extraHeaderLines,
      '',
      'This source must remain byte-for-byte intact when compact refuses to archive it.',
    ],
    '\n',
  );
}

function compactArchiveCitation() {
  return createMemoryCodeCitation({
    extractorSet: 'native-code-graph-13',
    fileContentHash: {algorithm: 'sha256', value: Effect2.pipe('a', EffectString.repeat(64))},
    path: 'src/mcp_server_memory.ts',
    repositoryId: Effect2.pipe('b', EffectString.repeat(64)),
    repositoryIdentityKind: 'remote',
    sourceCommit: Effect2.pipe('c', EffectString.repeat(40)),
    sourceDirty: false,
    sourceSnapshotId: `cgsn_${Effect2.pipe('d', EffectString.repeat(40))}`,
    target: {kind: 'file'},
    version: 1,
  });
}
