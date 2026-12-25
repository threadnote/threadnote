import {Array as EffectArray} from 'effect';
import {TestError} from '@threadnote/testing/test-error';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {expect, it} from '@effect/vitest';
import {Clock, Context, Deferred, Effect, Exit, Fiber, FileSystem, Layer, Option, Path, Scope} from 'effect';
import {describe} from 'vitest';
import {TestClock} from 'effect/testing';
import {isolatedLocalModelRuntimeLayer} from '@threadnote/threadnote/effect/ai/isolated-local-model-runtime';
import {LocalModelRuntime} from '@threadnote/inference/engine/local-model-runtime';
import {CliOutput} from '@threadnote/threadnote/effect/cli/output';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {EffectMcpServerAdapter, EffectMcpServerRegistry} from '@threadnote/threadnote/effect/ai/mcp';
import {withMemoryUriLocks} from '@threadnote/memory/lock';
import {ResourceIoFailed, ResourceStore} from '@threadnote/store/resource-store';
import {sha256Hex} from '@threadnote/platform/digest';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {
  ReadyRecallReadWorkerAdmission,
  RECALL_READY_READ_MILLISECONDS,
} from '@threadnote/threadnote/recall/ready_read_boundary';
import {
  runArchive,
  runCompact,
  runEnrichMemories,
  runExportPack,
  runForget,
  runImportPack,
  runList,
  runRead,
  runRecall,
  runRemember,
} from '@threadnote/threadnote/memory/index';
import {BUILTIN_MODEL_MANIFESTS} from '@threadnote/inference/models/builtin';
import {LocalModelCatalog} from '@threadnote/inference/models/catalog';
import {selectLocalModel} from '@threadnote/inference/models/selection';
import {LocalModelStore, type LocalModelStoreShape} from '@threadnote/inference/models/store';
import {loadRecallIndex, loadRecallIndexData} from '@threadnote/recall/index';
import {recallResourceInvalidationLayer} from '@threadnote/recall/resource-invalidation';
import {prepareRecallSections} from '@threadnote/recall/runtime';
import {
  createMemoryCodeCitation,
  MEMORY_SCHEMA_VERSION,
  MAX_SUPPORTED_MEMORY_SCHEMA_VERSION,
} from '@threadnote/memory/code/citation';
import {formatMemoryDocument, parseMemoryDocument} from '@threadnote/memory/document';
import {memoryIdentityAlias} from '@threadnote/memory/identity-alias';
import {readMemoryWithRelocations, recordMemoryRelocation} from '@threadnote/memory/relocation';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {registerArchiveTool} from '../../src/mcp/server/archive.js';
import {registerCompactTool} from '../../src/mcp/server/memory.js';
import {fatalLocalModelWorkerHarness} from '../helpers/fatal-local-model-worker.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const generationManifest = Option.getOrUndefined(
  EffectArray.findFirst(BUILTIN_MODEL_MANIFESTS, candidate => candidate.role === 'generation'),
)!;

describe('native memory workflow', () => {
  it.effect('stores canonical memory when optional enrichment repeatedly crashes its native child', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const scope = yield* Scope.Scope;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-enrichment-crash-'});
        const manifestPath = path.join(home, 'seed-manifest.yaml');
        yield* fs.writeFileString(manifestPath, 'version: 1\nprojects: []\n');
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath,
          user: 'tester',
        };
        const catalog = yield* LocalModelCatalog;
        yield* selectLocalModel(home, catalog, 'generation', generationManifest.id);

        const fatalWorker = fatalLocalModelWorkerHarness();
        const isolatedContext = yield* Layer.buildWithScope(
          isolatedLocalModelRuntimeLayer({
            idleTimeoutMs: 0,
            requestDeadlineMs: 2_000,
            spawnWorker: fatalWorker.spawnWorker,
          }),
          scope,
        );
        const isolatedRuntime = Context.get(isolatedContext, LocalModelRuntime);
        const modelPath = path.join(home, 'models', 'synthetic-generation.gguf');
        const installation = {
          bytes: generationManifest.size,
          installed: true,
          modelId: generationManifest.id,
          partialBytes: 0,
          path: modelPath,
          verified: true,
        };
        const modelStore = LocalModelStore.of({
          install: () => Effect.die(TestError.make({message: 'Unexpected model install'})),
          path: () => modelPath,
          remove: () => Effect.die(TestError.make({message: 'Unexpected model removal'})),
          status: () => Effect.succeed(installation),
          verify: () => Effect.die(TestError.make({message: 'Unexpected model verification'})),
        } satisfies LocalModelStoreShape);

        const remembered = yield* captureConsole(
          runRemember(config, {
            kind: 'durable',
            project: 'threadnote',
            sourceAgentClient: 'test',
            text: 'Canonical memory survives a fatal optional enrichment worker.',
            topic: 'fatal-enrichment-containment',
          }).pipe(
            Effect.provideService(LocalModelRuntime, isolatedRuntime),
            Effect.provideService(LocalModelStore, modelStore),
          ),
        );

        const canonicalPath = path.join(
          home,
          'data',
          'local',
          'user',
          'tester',
          'memories',
          'durable',
          'projects',
          'threadnote',
          'fatal-enrichment-containment.md',
        );
        expect(yield* fs.exists(canonicalPath)).toBe(true);
        expect(yield* fs.readFileString(canonicalPath)).toContain(
          'Canonical memory survives a fatal optional enrichment worker.',
        );
        expect(remembered.output).toContain('Local AI memory enrichment skipped:');
        expect(remembered.output).toContain('Stored memory:');
        expect(fatalWorker.spawnCount()).toBe(2);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('delivers a memory to a reader that is slower than the read deadline', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-slow-reader-'});
        const manifestPath = path.join(home, 'seed-manifest.yaml');
        yield* fs.writeFileString(manifestPath, 'version: 1\nprojects: []\n');
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath,
          user: 'tester',
        };
        yield* runRemember(config, {
          kind: 'durable',
          project: 'threadnote',
          text: 'A slow reader still receives this memory.',
          topic: 'slow-reader',
        });
        let written = '';
        const output = yield* CliOutput;
        yield* runRead(config, 'threadnote://user/tester/memories/durable/projects/threadnote/slow-reader.md', {}).pipe(
          Effect.provideService(
            CliOutput,
            CliOutput.of({
              ...output,
              writeFinal: content =>
                TestClock.adjust(RECALL_READY_READ_MILLISECONDS * 2).pipe(
                  Effect.andThen(
                    Effect.sync(() => {
                      written = content;
                    }),
                  ),
                ),
            }),
          ),
          Effect.provideService(ReadyRecallReadWorkerAdmission, {enabled: true}),
        );
        expect(written).toContain('A slow reader still receives this memory.');
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('stores, reads, lists, recalls, and forgets in the owned canonical store', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-memory-'});
        const manifestPath = path.join(home, 'seed-manifest.yaml');
        yield* fs.writeFileString(manifestPath, 'version: 1\nprojects: []\n');
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath,
          user: 'tester',
        };
        yield* TestClock.setTime(yield* Clock.currentTimeMillis);
        const uri = 'threadnote://user/tester/memories/durable/projects/threadnote/lease-recovery.md';

        yield* runRemember(config, {
          kind: 'durable',
          project: 'threadnote',
          text: 'QX7 lease recovery resumes a worker after three missed heartbeats.',
          topic: 'lease-recovery',
        });

        const read = yield* captureConsole(runRead(config, uri, {}));
        expect(read.output).toContain('QX7 lease recovery');

        const list = yield* captureConsole(
          runList(config, 'threadnote://user/tester/memories/durable/projects/threadnote', {recursive: true}),
        );
        expect(list.output).toContain(uri);

        const indexed = yield* loadRecallIndex(config, {
          forceRefresh: true,
          includeInactive: false,
          query: 'QX7 missed heartbeat lease recovery',
        });
        expect(EffectArray.map(indexed, candidate => candidate.uri)).toContain(uri);
        const canonicalContent = yield* fs.readFileString(
          path.join(
            home,
            'data',
            'local',
            'user',
            'tester',
            'memories',
            'durable',
            'projects',
            'threadnote',
            'lease-recovery.md',
          ),
        );
        const memoryId = parseMemoryDocument(uri, canonicalContent)?.metadata.memoryId;
        expect(memoryId).toBeDefined();
        // A CLI write without --source-agent-client is attributed to the CLI, not to a guessed agent.
        expect(parseMemoryDocument(uri, canonicalContent)?.metadata.sourceAgentClient).toBe('cli');
        const aliasRead = yield* captureConsole(runRead(config, memoryIdentityAlias(memoryId!), {}));
        expect(aliasRead.output).toContain('QX7 lease recovery');

        const replacement = yield* captureConsole(
          runRemember(config, {
            kind: 'durable',
            project: 'threadnote',
            replace: memoryIdentityAlias(memoryId!),
            sourceAgentClient: 'test',
            text: 'QX7 lease recovery now retries stale ownership claims.',
            topic: 'lease-recovery',
          }),
        );
        expect(replacement.output).toContain(`Updated existing memory in place: ${uri}`);
        expect(
          yield* fs.readFileString(
            path.join(
              home,
              'data',
              'local',
              'user',
              'tester',
              'memories',
              'durable',
              'projects',
              'threadnote',
              'lease-recovery.md',
            ),
          ),
        ).toContain('QX7 lease recovery now retries stale ownership claims.');

        const recall = yield* captureConsole(
          runRecall(config, {
            inferScope: false,
            query: 'QX7 missed heartbeat lease recovery',
          }),
        );
        expect(recall.output).toContain(uri);
        expect(recall.output).not.toContain('background service');
        expect(recall.value.ranked[0]).toEqual(expect.objectContaining({category: 'memories', uri}));
        expect(recall.value.totalRanked).toBeGreaterThanOrEqual(recall.value.ranked.length);
        expect(recall.output).toContain('1. lease recovery · today ·');

        yield* runForget(config, uri, {});
        expect(
          yield* fs.exists(
            path.join(
              home,
              'data',
              'local',
              'user',
              'tester',
              'memories',
              'durable',
              'projects',
              'threadnote',
              'lease-recovery.md',
            ),
          ),
        ).toBe(false);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('prints canonical-recall recovery when a historical memory URI has no relocation receipt', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-missing-relocation-'});
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: path.join(home, 'seed-manifest.yaml'),
          user: 'tester',
        };
        const uri = 'threadnote://user/tester/memories/durable/projects/threadnote/historical-published-contract.md';

        const observed = yield* captureConsole(runRead(config, uri, {}).pipe(Effect.exit));

        expect(Exit.isFailure(observed.value)).toBe(true);
        const recoveryLine = Option.getOrUndefined(
          EffectArray.findFirst(
            Effect2.pipe(observed.output, EffectString.split('\n')),
            __effectArrayValue =>
              !!(line => Effect2.pipe(line, EffectString.startsWith('{"code":"memory-resource-not-found"')))(
                __effectArrayValue,
              ),
          ),
        );
        expect(recoveryLine).toBeDefined();
        expect(JSON.parse(recoveryLine!)).toEqual({
          code: 'memory-resource-not-found',
          nextAction: {
            arguments: {query: 'historical-published-contract'},
            tool: 'recall_context',
          },
          recoveryAction: 'recall-canonical-uri',
          requestedUri: uri,
          retryable: false,
          summary:
            'The memory may have moved or been published before relocation receipts were available. Recall by its stable topic, then read the canonical URI returned.',
          type: 'threadnote-memory-read-recovery',
          version: 1,
        });
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('preserves a receipt-witnessed identity when replacing an id-less destination by alias', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const store = yield* ResourceStore;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-replace-receipt-identity-'});
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: path.join(home, 'seed-manifest.yaml'),
          user: 'tester',
        };
        yield* fs.writeFileString(config.manifestPath, 'version: 1\nprojects: []\n');
        const location = {account: config.account, home, user: config.user};
        const sourceUri = 'threadnote://user/tester/memories/durable/projects/threadnote/receipt-source.md';
        const targetUri = 'threadnote://user/tester/memories/durable/projects/threadnote/receipt-target.md';
        const memoryId = 'tn_receipt_replace_identity';
        const original = formatMemoryDocument(
          'MEMORY',
          {
            kind: 'durable',
            memoryId,
            project: 'threadnote',
            schemaVersion: MEMORY_SCHEMA_VERSION,
            sourceAgentClient: 'test',
            status: 'active',
            timestamp: '2026-09-18T00:00:00.000Z',
            topic: 'receipt-target',
          },
          'Receipt-witnessed replacement source.',
        );
        const missingIdentity = Effect2.pipe(original, EffectString.replace(`memory_id: ${memoryId}\n`, ''));
        yield* store.write(location, sourceUri, original, {mode: 'create'});
        yield* store.write(location, targetUri, original, {mode: 'create'});
        yield* recordMemoryRelocation(config, {
          fromContent: original,
          fromUri: sourceUri,
          toContent: original,
          toUri: targetUri,
        });
        yield* store.remove(location, sourceUri);
        yield* store.write(location, targetUri, missingIdentity, {mode: 'upsert'});
        yield* loadRecallIndex(config, {forceRefresh: true, includeInactive: false});

        yield* runRemember(config, {
          kind: 'durable',
          project: 'threadnote',
          replace: memoryIdentityAlias(memoryId),
          sourceAgentClient: 'test',
          text: 'Receipt-witnessed replacement keeps its stable identity.',
          topic: 'receipt-target',
        });

        const updated = yield* store.read(location, targetUri);
        expect(parseMemoryDocument(targetUri, updated)?.metadata.memoryId).toBe(memoryId);
        const aliasRead = yield* captureConsole(runRead(config, memoryIdentityAlias(memoryId), {}));
        expect(aliasRead.output).toContain('Receipt-witnessed replacement keeps its stable identity.');
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('leaves pending-anchor memory revisions out of enrichment plans', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-enrichment-pending-'});
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: path.join(home, 'seed-manifest.yaml'),
          user: 'tester',
        };
        const uri = 'threadnote://user/tester/memories/durable/projects/threadnote/pending-enrichment.md';
        yield* runRemember(config, {
          kind: 'durable',
          project: 'threadnote',
          sourceAgentClient: 'test',
          text: 'Pending anchors must survive optional keyword enrichment.',
          topic: 'pending-enrichment',
        });
        const pendingRoot = path.join(
          home,
          'data',
          'local',
          'user',
          'tester',
          'private',
          'deferred-code-anchors',
          'v1',
        );
        yield* fs.makeDirectory(pendingRoot, {recursive: true, mode: 0o700});
        yield* fs.writeFileString(path.join(pendingRoot, `${yield* sha256Hex(uri)}-tnca_test.json`), '{}\n', {
          mode: 0o600,
        });

        const preview = yield* captureConsole(runEnrichMemories(config, {apply: false, force: true}));
        expect(preview.output).toContain('Memory enrichment: 0 would be processed');
        expect(preview.output).toContain('1 pending-anchor memory file(s) skipped');
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('skips handoffs in forced batch enrichment previews', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-enrichment-handoff-'});
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: path.join(home, 'seed-manifest.yaml'),
          user: 'tester',
        };
        yield* runRemember(config, {
          kind: 'handoff',
          project: 'threadnote',
          sourceAgentClient: 'test',
          text: 'Handoff facts remain authoritative without generated search aliases.',
          topic: 'handoff-enrichment',
        });

        const preview = yield* captureConsole(runEnrichMemories(config, {apply: false, force: true}));
        expect(preview.output).toContain('Memory enrichment: 0 would be processed');
        expect(preview.output).toContain('1 handoff/smoke memory record(s) skipped');
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('refuses replacement when raw schema headers are unsafe or duplicated', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-schema-guard-'});
        const manifestPath = path.join(home, 'seed-manifest.yaml');
        yield* fs.writeFileString(manifestPath, 'version: 1\nprojects: []\n');
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath,
          user: 'tester',
        };
        const store = yield* ResourceStore;
        const location = {account: config.account, home: config.agentContextHome, user: config.user};
        const cases = [
          {
            expected: 'canonical positive safe integer',
            schemaLines: [`schema_version: ${Effect2.pipe('9', EffectString.repeat(80))}`],
            topic: 'unsafe-version',
          },
          {
            expected: 'must appear exactly once',
            schemaLines: ['schema_version: 4', 'schema_version: 5'],
            topic: 'duplicate-version',
          },
        ] as const;

        for (const testCase of cases) {
          const uri = `threadnote://user/tester/memories/durable/projects/threadnote/${testCase.topic}.md`;
          const original = EffectArray.join(
            [
              'MEMORY',
              'kind: durable',
              'status: active',
              'project: threadnote',
              `topic: ${testCase.topic}`,
              ...testCase.schemaLines,
              '',
              'Future-owned content must remain byte-for-byte unchanged.',
            ],
            '\n',
          );
          yield* store.write(location, uri, original, {mode: 'create'});

          const error = yield* Effect.flip(
            runRemember(config, {
              kind: 'durable',
              project: 'threadnote',
              replace: uri,
              text: 'Attempted replacement.',
              topic: testCase.topic,
            }),
          );

          expect(String(error)).toContain(testCase.expected);
          expect(yield* store.read(location, uri)).toBe(original);
        }
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('requires explicit same-topic replacement before overwriting schema or clearing citations', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-explicit-replace-'});
        const manifestPath = path.join(home, 'seed-manifest.yaml');
        yield* fs.writeFileString(manifestPath, 'version: 1\nprojects: []\n');
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath,
          user: 'tester',
        };
        const store = yield* ResourceStore;
        const location = {account: config.account, home: config.agentContextHome, user: config.user};
        const futureTopic = 'implicit-future-version';
        const futureUri = `threadnote://user/tester/memories/durable/projects/threadnote/${futureTopic}.md`;
        const future = EffectArray.join(
          [
            'MEMORY',
            'kind: durable',
            'status: active',
            'project: threadnote',
            `topic: ${futureTopic}`,
            `schema_version: ${MAX_SUPPORTED_MEMORY_SCHEMA_VERSION + 1}`,
            'future_writer_field: preserve-me',
            '',
            'Future-owned content must remain unchanged.',
          ],
          '\n',
        );
        yield* store.write(location, futureUri, future, {mode: 'create'});

        const futureError = yield* Effect.flip(
          runRemember(config, {
            kind: 'durable',
            project: 'threadnote',
            text: 'Implicit overwrite attempt.',
            topic: futureTopic,
          }),
        );
        expect(String(futureError)).toContain('newer than supported');
        expect(yield* store.read(location, futureUri)).toBe(future);

        const citationTopic = 'implicit-citation-clear';
        const citationUri = `threadnote://user/tester/memories/durable/projects/threadnote/${citationTopic}.md`;
        const citation = createMemoryCodeCitation({
          extractorSet: 'native-code-graph-13',
          fileContentHash: {algorithm: 'sha256', value: Effect2.pipe('a', EffectString.repeat(64))},
          path: 'apps/threadnote/src/memory/index.ts',
          repositoryId: Effect2.pipe('b', EffectString.repeat(64)),
          repositoryIdentityKind: 'remote',
          sourceCommit: Effect2.pipe('c', EffectString.repeat(40)),
          sourceDirty: false,
          sourceSnapshotId: `cgsn_${Effect2.pipe('d', EffectString.repeat(40))}`,
          target: {kind: 'file'},
          version: 1,
        });
        const cited = formatMemoryDocument(
          'MEMORY',
          {
            codeCitations: [citation],
            kind: 'durable',
            project: 'threadnote',
            schemaVersion: MEMORY_SCHEMA_VERSION,
            sourceAgentClient: 'codex',
            status: 'active',
            timestamp: '2026-08-26T20:00:00.000Z',
            topic: citationTopic,
          },
          'Citation-bearing memory.',
        );
        yield* store.write(location, citationUri, cited, {mode: 'create'});

        const citationError = yield* Effect.flip(
          runRemember(config, {
            kind: 'durable',
            project: 'threadnote',
            text: 'Implicit citation clear attempt.',
            topic: citationTopic,
          }),
        );
        expect(String(citationError)).toContain(`--replace ${citationUri}`);
        expect(yield* store.read(location, citationUri)).toBe(cited);

        const replacement = yield* captureConsole(
          runRemember(config, {
            kind: 'durable',
            project: 'threadnote',
            replace: citationUri,
            text: 'Explicit citation clear.',
            topic: citationTopic,
          }),
        );
        expect(replacement.output).toContain('Cleared 1 prior code citation(s)');
        const updated = parseMemoryDocument(citationUri, yield* store.read(location, citationUri));
        expect(updated?.body).toBe('Explicit citation clear.');
        expect(updated?.metadata.codeCitations).toBeUndefined();
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('previews and recursively forgets an exact shared team subtree while preserving siblings', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-forget-subtree-'});
        const manifestPath = path.join(home, 'seed-manifest.yaml');
        yield* fs.writeFileString(manifestPath, 'version: 1\nprojects: []\n');
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath,
          user: 'tester',
        };
        const store = yield* ResourceStore;
        const location = {account: config.account, home: config.agentContextHome, user: config.user};
        const retired = 'threadnote://user/tester/memories/shared/retired';
        const nested = `${retired}/durable/projects/app/memory.md`;
        const sibling = 'threadnote://user/tester/memories/shared/active/durable/projects/app/memory.md';
        yield* store.write(location, nested, 'retired', {mode: 'create'});
        yield* store.write(location, sibling, 'active', {mode: 'create'});

        const preview = yield* captureConsole(runForget(config, retired, {dryRun: true}));
        expect(preview.output).toContain(`Would remove the folder ${retired} with 1 note`);
        expect(yield* store.read(location, nested)).toBe('retired');

        yield* runForget(config, retired, {recursive: true});

        expect(Option.isNone(yield* Effect.option(store.stat(location, retired)))).toBe(true);
        expect(yield* store.read(location, sibling)).toBe('active');
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('rolls back an archive copy when its source changes during the archive write', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-archive-race-'});
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: path.join(home, 'seed-manifest.yaml'),
          user: 'tester',
        };
        const store = yield* ResourceStore;
        const location = {account: config.account, home: config.agentContextHome, user: config.user};
        const sourceUri = 'threadnote://user/tester/memories/handoffs/active/threadnote/archive-race.md';
        const original = EffectArray.join(
          [
            'HANDOFF',
            'kind: handoff',
            'status: active',
            'project: threadnote',
            'topic: archive-race',
            'source_agent_client: test',
            'timestamp: 2026-07-01T00:00:00.000Z',
            '',
            'Original archive candidate.',
          ],
          '\n',
        );
        const changed = `${original}\n\nConcurrent source update.`;
        yield* store.write(location, sourceUri, original, {mode: 'create'});

        let sourceChanged = false;
        const racingStore = ResourceStore.of({
          ...store,
          writeChecked: (writeLocation, writeUri, content, options, check) =>
            store.writeChecked(writeLocation, writeUri, content, options, check).pipe(
              Effect.tap(() => {
                if (sourceChanged || !Effect2.pipe(writeUri, EffectString.includes('/handoffs/archived/')))
                  return Effect.void;
                sourceChanged = true;
                return store.write(location, sourceUri, changed, {mode: 'replace'}).pipe(Effect.asVoid);
              }),
            ),
        });

        const failure = yield* Effect.flip(
          runArchive(config, sourceUri, {
            expectedContent: original,
            kind: 'handoff',
            project: 'threadnote',
            topic: 'archive-race',
          }).pipe(Effect.provideService(ResourceStore, racingStore)),
        );

        expect(String(failure)).toContain('archived copy was rolled back');
        expect(yield* store.read(location, sourceUri)).toBe(changed);
        const archived = yield* store
          .list(location, 'threadnote://user/tester/memories/handoffs/archived/threadnote')
          .pipe(Effect.catchTag('ResourceNotFound', () => Effect.succeed([])));
        expect(archived).toEqual([]);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('archives a note by the tool with its own kind and opens it at the old address', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-archive-tool-'});
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: path.join(home, 'seed-manifest.yaml'),
          user: 'tester',
        };
        const store = yield* ResourceStore;
        const location = {account: config.account, home: config.agentContextHome, user: config.user};
        const server = new EffectMcpServerAdapter('test', '1', 'archive fixture');
        registerArchiveTool(server, config, 'archive_context', 'Archive.');
        const uriOf = (topic: string) => `threadnote://user/tester/memories/durable/projects/app/${topic}.md`;
        const save = (topic: string) =>
          store.write(
            location,
            uriOf(topic),
            `MEMORY\nkind: durable\nstatus: active\nproject: app\ntopic: ${topic}\nmemory_id: tn_archive_${topic}\n\nText of ${topic}.`,
            {mode: 'create'},
          );
        const archive = (topic: string, options: object = {}) =>
          server.invokeTool('archive_context', {uri: uriOf(topic), ...options});
        const opened = (topic: string) =>
          Effect.map(readMemoryWithRelocations(config, uriOf(topic)), ({canonicalUri, content}) => ({
            canonicalUri,
            ...parseMemoryDocument(canonicalUri, content)?.metadata,
          }));

        yield* save('inferred');
        const preview = yield* captureConsole(runArchive(config, uriOf('inferred'), {dryRun: true}));
        expect(preview.output).toContain('kind: durable\nstatus: archived\nproject: app\ntopic: inferred');
        expect(preview.output).toContain('/memories/durable/archived/app/');
        expect(preview.output).toContain(`Would remove archived native resource: ${uriOf('inferred')}`);
        expect(yield* opened('inferred')).toMatchObject({canonicalUri: uriOf('inferred'), status: 'active'});
        const missing = yield* Effect.flip(runArchive(config, uriOf('missing'), {dryRun: true}));
        expect(String(missing)).toContain('does not exist');

        expect(yield* archive('inferred')).toMatchObject({
          content: [{text: expect.stringContaining('Archived original memory')}],
        });
        expect(yield* opened('inferred')).toMatchObject({
          canonicalUri: expect.stringContaining('/memories/durable/archived/app/'),
          kind: 'durable',
          status: 'archived',
        });

        yield* save('explicit');
        yield* archive('explicit', {kind: 'incident'});
        expect(yield* opened('explicit')).toMatchObject({kind: 'incident', status: 'archived'});

        yield* save('kept');
        const copies = () => store.list(location, 'threadnote://user/tester/memories/durable/archived/app');
        const before = yield* copies();
        const refusing = ResourceStore.of({
          ...store,
          remove: (target, uri, options) =>
            uri === uriOf('kept')
              ? Effect.fail(ResourceIoFailed.make({cause: 'test', message: 'No removal.', operation: 'remove', uri}))
              : store.remove(target, uri, options),
        });
        const kept = yield* archive('kept').pipe(Effect.provideService(ResourceStore, refusing));
        expect(JSON.stringify(kept.content)).toContain('No removal.');
        expect(yield* copies()).toEqual(before);
        // Nor does a receipt stay.
        yield* store.remove(location, uriOf('kept'));
        expect(Exit.isFailure(yield* Effect.exit(opened('kept')))).toBe(true);

        // The store does not read or remove a link, so the tool must not write a copy of it.
        yield* save('link-target');
        const root = path.join(home, 'data', 'local', 'user', 'tester', 'memories', 'durable', 'projects', 'app');
        yield* fs.symlink(path.join(root, 'link-target.md'), path.join(root, 'linked.md'));
        for (const attempt of [1, 2]) {
          expect(yield* archive('linked'), `attempt ${attempt}`).toMatchObject({isError: true});
          expect(yield* copies(), `attempt ${attempt}`).toEqual(before);
        }
        expect(yield* fs.readFileString(path.join(root, 'linked.md'))).toContain('Text of link-target.');

        // Another program can delete the file after the check of the store. Then the removal fails, and the archived copy
        // is the only one.
        const racing = yield* ResourceStore.pipe(
          provideTestLayer(ResourceStore.layer.pipe(Layer.provide(recallResourceInvalidationLayer))),
          Effect.provideService(
            FileSystem.FileSystem,
            FileSystem.FileSystem.of({
              ...fs,
              remove: (target, options) =>
                /\/gone-\w+\.md$/u.test(target)
                  ? Effect.andThen(fs.remove(target), fs.remove(target, options))
                  : fs.remove(target, options),
            }),
          ),
        );
        // Or it deletes the file before the removal starts.
        const losing = (topic: string) => {
          const lose = (uri: string) =>
            EffectString.includes('/archived/')(uri) ? store.remove(location, uriOf(topic)) : Effect.void;
          return ResourceStore.of({
            ...store,
            write: (target, uri, content, options) =>
              store.write(target, uri, content, options).pipe(Effect.tap(() => lose(uri))),
            writeChecked: (target, uri, content, options, check) =>
              store.writeChecked(target, uri, content, options, check).pipe(Effect.tap(() => lose(uri))),
          });
        };
        const byTool = (topic: string) => Effect.map(archive(topic), result => JSON.stringify(result.content));
        const byCommand = (topic: string) => Effect.map(Effect.flip(runArchive(config, uriOf(topic), {})), String);
        for (const [topic, run, failing, reason] of [
          ['gone-tool', byTool, racing, 'Resource remove failed'],
          ['gone-command', byCommand, racing, 'Resource remove failed'],
          ['lost-tool', byTool, losing('lost-tool'), 'gone or not readable'],
          ['lost-command', byCommand, losing('lost-command'), 'gone or not readable'],
        ] as const) {
          yield* save(topic);
          const message = yield* run(topic).pipe(Effect.provideService(ResourceStore, failing));
          const note = yield* opened(topic);
          expect(note, topic).toMatchObject({status: 'archived', topic});
          expect(message, topic).toContain(reason);
          expect(message, topic).toContain(note.canonicalUri);
        }

        // The store does not clear the receipt of the first archive, so the second one cannot have its own.
        yield* save('unlinked');
        yield* archive('unlinked');
        yield* save('unlinked');
        yield* TestClock.adjust('1 second');
        const unlinked = JSON.stringify((yield* archive('unlinked')).content);
        expect(unlinked).toContain('The old address will not open');
        expect(unlinked).toContain('Archived original memory');
        expect(Option.isNone(yield* Effect.option(store.stat(location, uriOf('unlinked'))))).toBe(true);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('archives a note one time when two archives overlap', () =>
    // A wait for the lock of the note needs live time.
    TestClock.withLive(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-archive-overlap-'});
          const config: RuntimeConfig = {
            account: 'local',
            agentContextHome: home,
            agentId: 'threadnote',
            manifestPath: path.join(home, 'seed-manifest.yaml'),
            user: 'tester',
          };
          const store = yield* ResourceStore;
          const location = {account: config.account, home: config.agentContextHome, user: config.user};
          const server = new EffectMcpServerAdapter('test', '1', 'archive fixture');
          registerArchiveTool(server, config, 'archive_context', 'Archive.');
          const byTool = (uri: string) =>
            Effect.map(server.invokeTool('archive_context', {uri}), result => result.isError !== true);
          const byCommand = (uri: string) =>
            Effect.map(Effect.exit(captureConsole(runArchive(config, uri, {}))), Exit.isSuccess);
          for (const [project, other] of [
            ['tools', byTool],
            ['command', byCommand],
          ] as const) {
            const uri = `threadnote://user/tester/memories/durable/projects/${project}/overlap.md`;
            yield* store.write(
              location,
              uri,
              `MEMORY\nkind: durable\nstatus: active\nproject: ${project}\ntopic: overlap\nmemory_id: tn_overlap_${project}\n\nText.`,
              {mode: 'create'},
            );
            const archived = yield* Effect.all([byTool(uri), other(uri)], {concurrency: 'unbounded'});
            expect(EffectArray.filter(archived, Boolean), project).toHaveLength(1);
            const copies = yield* store.list(location, `threadnote://user/tester/memories/durable/archived/${project}`);
            expect(copies, project).toHaveLength(1);
            expect((yield* readMemoryWithRelocations(config, uri)).canonicalUri, project).toBe(copies[0].uri);
          }
        }),
      ),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('keeps concurrent compact updates independent without a shared scratch file', () =>
    TestClock.withLive(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-compact-concurrency-'});
          const store = yield* ResourceStore;
          const projects = ['alpha', 'beta'] as const;
          // The former scratch path was keyed only by agentContextHome, so
          // distinct account stores still collided here while avoiding an
          // unrelated account-wide mutation-lock bottleneck in this test.
          const cases = EffectArray.map(projects, project => ({
            config: {
              account: `local-${project}`,
              agentContextHome: home,
              agentId: 'threadnote',
              manifestPath: path.join(home, 'seed-manifest.yaml'),
              user: 'tester',
            } satisfies RuntimeConfig,
            copy: `threadnote://user/tester/memories/durable/projects/${project}/threadnote-copy.md`,
            project,
            stable: `threadnote://user/tester/memories/durable/projects/${project}/contract.md`,
          }));
          for (const candidate of cases) {
            const location = {
              account: candidate.config.account,
              home: candidate.config.agentContextHome,
              user: candidate.config.user,
            };
            const content = EffectArray.join(
              [
                'MEMORY',
                'kind: durable',
                'status: active',
                `project: ${candidate.project}`,
                'topic: contract',
                'source_agent_client: test',
                'timestamp: 2026-08-20T00:00:00.000Z',
                '',
                `Contract for ${candidate.project}.`,
              ],
              '\n',
            );
            yield* store.write(location, candidate.stable, content, {mode: 'create'});
            yield* store.write(location, candidate.copy, content, {mode: 'create'});
            const pendingRoot = path.join(
              home,
              'data',
              candidate.config.account,
              'user',
              'tester',
              'private',
              'deferred-code-anchors',
              'v1',
            );
            yield* fs.makeDirectory(pendingRoot, {recursive: true, mode: 0o700});
            for (const uri of [candidate.stable, candidate.copy]) {
              yield* fs.writeFileString(path.join(pendingRoot, `${yield* sha256Hex(uri)}-tnca_test.json`), '{}\n', {
                mode: 0o600,
              });
            }
          }

          let sharedScratchWrites = 0;
          const observedFileSystem = FileSystem.FileSystem.of({
            ...fs,
            writeFileString: (target, content, options) => {
              if (Effect2.pipe(target, EffectString.endsWith('/compact-memory-update.txt'))) sharedScratchWrites += 1;
              return fs.writeFileString(target, content, options);
            },
          });
          yield* Effect.forEach(
            cases,
            candidate => captureConsole(runCompact(candidate.config, {apply: true, project: candidate.project})),
            {concurrency: 'unbounded'},
          ).pipe(Effect.provideService(FileSystem.FileSystem, observedFileSystem));

          expect(sharedScratchWrites).toBe(0);
          for (const candidate of cases) {
            const location = {
              account: candidate.config.account,
              home: candidate.config.agentContextHome,
              user: candidate.config.user,
            };
            const kept = yield* store.read(location, candidate.stable);
            expect(kept).toContain(`- ${candidate.stable}`);
            expect(kept).toContain(`- ${candidate.copy}`);
            expect(Option.isNone(yield* Effect.option(store.stat(location, candidate.copy)))).toBe(true);
            const pendingRoot = path.join(
              home,
              'data',
              candidate.config.account,
              'user',
              'tester',
              'private',
              'deferred-code-anchors',
              'v1',
            );
            expect(
              EffectArray.filter(
                yield* fs.readDirectory(pendingRoot),
                __effectArrayValue2 =>
                  !!(name => Effect2.pipe(name, EffectString.endsWith('.json')))(__effectArrayValue2),
              ),
            ).toEqual([]);
          }
        }),
      ),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('preserves the unchanged duplicate when the survivor is removed or mutated during compact apply', () =>
    TestClock.withLive(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-compact-survivor-race-'});
          const store = yield* ResourceStore;

          for (const race of ['mutate', 'remove'] as const) {
            const home = path.join(root, race);
            const config: RuntimeConfig = {
              account: 'local',
              agentContextHome: home,
              agentId: 'threadnote',
              manifestPath: path.join(home, 'seed-manifest.yaml'),
              user: 'tester',
            };
            const location = {account: config.account, home: config.agentContextHome, user: config.user};
            const survivorUri = `threadnote://user/tester/memories/durable/projects/${race}/contract.md`;
            const duplicateUri = `threadnote://user/tester/memories/durable/projects/${race}/threadnote-copy.md`;
            const original = EffectArray.join(
              [
                'MEMORY',
                'kind: durable',
                'status: active',
                `project: ${race}`,
                'topic: contract',
                'source_agent_client: test',
                'timestamp: 2026-08-20T00:00:00.000Z',
                '',
                `Stable ${race} contract.`,
              ],
              '\n',
            );
            const concurrentContent = `${original}\n\nConcurrent survivor mutation.`;
            yield* store.write(location, survivorUri, original, {mode: 'create'});
            yield* store.write(location, duplicateUri, original, {mode: 'create'});

            let raced = false;
            const racingStore = ResourceStore.of({
              ...store,
              write: (writeLocation, writeUri, content, options) =>
                store.write(writeLocation, writeUri, content, options).pipe(
                  Effect.tap(() => {
                    if (raced || writeUri !== survivorUri) return Effect.void;
                    raced = true;
                    return race === 'remove'
                      ? store.remove(location, survivorUri)
                      : store.write(location, survivorUri, concurrentContent, {mode: 'replace'}).pipe(Effect.asVoid);
                  }),
                ),
            });

            const failure = yield* Effect.flip(
              captureConsole(runCompact(config, {apply: true, project: race})).pipe(
                Effect.provideService(ResourceStore, racingStore),
              ),
            );

            expect(raced).toBe(true);
            expect(String(failure)).toContain('survivor changed during its hygiene update');
            expect(String(failure)).toContain('exact duplicate was preserved');
            expect(yield* store.read(location, duplicateUri)).toBe(original);
            if (race === 'remove') {
              expect(Option.isNone(yield* Effect.option(store.stat(location, survivorUri)))).toBe(true);
            } else {
              expect(yield* store.read(location, survivorUri)).toBe(concurrentContent);
            }
          }
        }),
      ),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('compacts notes whose files end with a line break and refuses a change before its write or removal', () =>
    TestClock.withLive(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-compact-line-break-'});
          const store = yield* ResourceStore;

          for (const surface of ['cli', 'mcp'] as const) {
            const home = path.join(root, surface);
            const config: RuntimeConfig = {
              account: 'local',
              agentContextHome: home,
              agentId: 'threadnote',
              manifestPath: path.join(home, 'seed-manifest.yaml'),
              user: 'tester',
            };
            const location = {account: config.account, home: config.agentContextHome, user: config.user};
            const uriOf = (name: string) => `threadnote://user/tester/memories/durable/projects/app/${name}.md`;
            const note = (topic: string, ...headers: readonly string[]) =>
              EffectArray.join(
                [
                  'MEMORY',
                  'kind: durable',
                  'status: active',
                  'project: app',
                  `topic: ${topic}`,
                  'source_agent_client: test',
                  'timestamp: 2026-08-20T00:00:00.000Z',
                  ...headers,
                  '',
                  `Stable ${topic} contract.`,
                  '',
                ],
                '\n',
              );
            const survivor = uriOf('contract');
            const duplicate = uriOf('threadnote-copy');
            const kept = uriOf('kept');
            for (const uri of [survivor, duplicate])
              yield* store.write(location, uri, note('contract'), {mode: 'create'});
            yield* store.write(location, kept, note('kept', `supersedes: ${kept}`), {mode: 'create'});

            const compact = Effect.gen(function* () {
              if (surface === 'cli')
                return (yield* captureConsole(runCompact(config, {apply: true, project: 'app'}))).output;
              const server = new EffectMcpServerRegistry();
              registerCompactTool(server, config);
              const result = yield* server.invokeTool('compact_context', {apply: true, project: 'app'});
              return result.isError === true ? yield* Effect.fail(JSON.stringify(result.content)) : '';
            });
            // Another program adds a line break between the read of the note and its write or removal.
            const change = (uri: string) =>
              store
                .read(location, uri)
                .pipe(Effect.flatMap(content => store.write(location, uri, `${content}\n`, {mode: 'replace'})));
            const changedBefore = (changed: string) =>
              ResourceStore.of({
                ...store,
                remove: (target, uri, options) =>
                  (uri === changed ? change(uri) : Effect.void).pipe(
                    Effect.andThen(store.remove(target, uri, options)),
                  ),
                write: (target, uri, content, options) =>
                  (uri === changed ? change(uri) : Effect.void).pipe(
                    Effect.andThen(store.write(target, uri, content, options)),
                  ),
              });
            // The tool uses the same function for the exact duplicates, so the command is enough here.
            for (const changed of surface === 'cli' ? [survivor, duplicate, kept] : []) {
              const refused = yield* compact.pipe(
                Effect.provideService(ResourceStore, changedBefore(changed)),
                Effect.flip,
              );
              expect(String(refused)).toContain(`Resource changed before mutation: ${changed}`);
              expect(yield* store.read(location, changed)).toMatch(/\.\n\n$/u);
            }

            yield* compact;
            expect(yield* store.read(location, survivor)).toContain('Stable contract contract.');
            expect(Option.isNone(yield* Effect.option(store.stat(location, duplicate)))).toBe(true);
            expect(yield* store.read(location, kept)).not.toContain('supersedes:');
          }
        }),
      ),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('rejects anchored and broad collection targets before forget mutation', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-forget-guard-'});
        const manifestPath = path.join(home, 'seed-manifest.yaml');
        yield* fs.writeFileString(manifestPath, 'version: 1\nprojects: []\n');
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath,
          user: 'tester',
        };

        const collectionFailure = yield* Effect.flip(
          runForget(config, 'threadnote://user/tester/memories/shared', {dryRun: true}),
        );
        expect(String(collectionFailure)).toContain('collection root');

        const resourceCollectionFailure = yield* Effect.flip(
          runForget(config, 'threadnote://resources/repos', {dryRun: true}),
        );
        expect(String(resourceCollectionFailure)).toContain('collection root');

        const anchorFailure = yield* Effect.flip(
          runForget(config, 'threadnote://user/tester/memories/durable/note.md#section', {dryRun: true}),
        );
        expect(String(anchorFailure)).toContain('anchored resource');
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('uses the SQLite exact index for a production no-hit recall instead of canonical grep scans', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-no-hit-'});
        const manifestPath = path.join(home, 'seed-manifest.yaml');
        yield* fs.writeFileString(manifestPath, 'version: 1\nprojects: []\n');
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath,
          user: 'tester',
        };
        const memoryRoot = path.join(
          home,
          'data',
          'local',
          'user',
          'tester',
          'memories',
          'durable',
          'projects',
          'threadnote',
        );
        yield* fs.makeDirectory(memoryRoot, {recursive: true});
        yield* Effect.forEach(
          Array.from({length: 100}, (_unused, index) => index),
          index =>
            fs.writeFileString(
              path.join(memoryRoot, `memory-${index}.md`),
              `# Memory ${index}\n\nA deterministic unrelated corpus entry ${index}.`,
            ),
          {concurrency: 16, discard: true},
        );
        yield* loadRecallIndex(config, {includeInactive: false, query: 'deterministic'});

        const store = yield* ResourceStore;
        let grepManyCalls = 0;
        const instrumentedStore = ResourceStore.of({
          ...store,
          grepMany: () =>
            Effect.sync(() => {
              grepManyCalls += 1;
              return [];
            }),
        });
        yield* captureConsole(
          runRecall(config, {
            inferScope: false,
            query: 'NOHIT-908172635',
          }),
        ).pipe(Effect.provideService(ResourceStore, instrumentedStore));

        expect(grepManyCalls).toBe(0);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('does not advertise dangling referenced-context pointers', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-references-'});
        const manifestPath = path.join(home, 'seed-manifest.yaml');
        yield* fs.writeFileString(manifestPath, 'version: 1\nprojects: []\n');
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath,
          user: 'tester',
        };
        const memoryRoot = path.join(
          home,
          'data',
          'local',
          'user',
          'tester',
          'memories',
          'durable',
          'projects',
          'threadnote',
        );
        const sourceUri = 'threadnote://user/tester/memories/durable/projects/threadnote/reference-source.md';
        const existingUri = 'threadnote://user/tester/memories/durable/projects/threadnote/existing-target.md';
        const missingUri = 'threadnote://user/tester/memories/durable/projects/threadnote/missing-target.md';
        yield* fs.makeDirectory(memoryRoot, {recursive: true});
        yield* fs.writeFileString(
          path.join(memoryRoot, 'reference-source.md'),
          EffectArray.join(
            [
              'MEMORY',
              'kind: durable',
              'status: active',
              'project: threadnote',
              'topic: reference-source',
              'source_agent_client: test',
              'timestamp: 2026-07-30T00:00:00.000Z',
              `references: ${existingUri}`,
              `references: ${missingUri}`,
              '',
              '# Reference source',
              '',
              'DANGLING-REFERENCE-908172635 belongs only to the surfaced source.',
            ],
            '\n',
          ),
        );
        yield* fs.writeFileString(
          path.join(memoryRoot, 'existing-target.md'),
          EffectArray.join(
            [
              'MEMORY',
              'kind: durable',
              'status: active',
              'project: threadnote',
              'topic: existing-target',
              'source_agent_client: test',
              'timestamp: 2026-07-30T00:00:00.000Z',
              '',
              '# Existing target',
              '',
              'Readable prior design context.',
            ],
            '\n',
          ),
        );
        yield* loadRecallIndex(config, {
          forceRefresh: true,
          includeInactive: false,
          query: 'DANGLING-REFERENCE-908172635',
        });

        const recalled = yield* captureConsole(
          runRecall(config, {
            inferScope: false,
            query: 'DANGLING-REFERENCE-908172635',
            threshold: '0.1',
          }),
        );

        expect(recalled.output).toContain(sourceUri);
        expect(recalled.output).toContain(existingUri);
        expect(recalled.output).not.toContain(missingUri);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('does not advertise a deleted memory that still has a stale lexical row', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-stale-lexical-'});
        const manifestPath = path.join(home, 'seed-manifest.yaml');
        yield* fs.writeFileString(manifestPath, 'version: 1\nprojects: []\n');
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath,
          user: 'tester',
        };
        const memoryRoot = path.join(
          home,
          'data',
          'local',
          'user',
          'tester',
          'memories',
          'durable',
          'projects',
          'threadnote',
        );
        const ghostUri = 'threadnote://user/tester/memories/durable/projects/threadnote/stale-lexical-ghost.md';
        const sentinel = 'STALE-LEXICAL-GHOST-847291056';
        yield* fs.makeDirectory(memoryRoot, {recursive: true});
        yield* fs.writeFileString(
          path.join(memoryRoot, 'stale-lexical-ghost.md'),
          EffectArray.join(
            [
              'MEMORY',
              'kind: durable',
              'status: active',
              'project: threadnote',
              'topic: stale-lexical-ghost',
              'source_agent_client: test',
              'timestamp: 2026-07-30T00:00:00.000Z',
              '',
              '# Stale lexical ghost',
              '',
              sentinel,
            ],
            '\n',
          ),
        );
        yield* loadRecallIndex(config, {
          forceRefresh: true,
          includeInactive: false,
          query: sentinel,
        });
        yield* fs.remove(path.join(memoryRoot, 'stale-lexical-ghost.md'));

        const recalled = yield* captureConsole(
          runRecall(config, {
            inferScope: false,
            query: sentinel,
            threshold: '0.1',
          }),
        );

        expect(recalled.output).not.toContain(ghostUri);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('round-trips the default pack root into the current user memories namespace', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-pack-'});
        const sourceHome = path.join(root, 'source');
        const targetHome = path.join(root, 'target');
        const packPath = path.join(root, 'memories.threadnote-pack.json');
        yield* fs.makeDirectory(sourceHome, {recursive: true});
        yield* fs.makeDirectory(targetHome, {recursive: true});
        const sourceConfig: RuntimeConfig = {
          account: 'local',
          agentContextHome: sourceHome,
          agentId: 'threadnote',
          manifestPath: path.join(sourceHome, 'seed-manifest.yaml'),
          user: 'source-user',
        };
        const targetConfig: RuntimeConfig = {
          ...sourceConfig,
          agentContextHome: targetHome,
          manifestPath: path.join(targetHome, 'seed-manifest.yaml'),
          user: 'target-user',
        };
        yield* TestClock.setTime(yield* Clock.currentTimeMillis);
        yield* runRemember(sourceConfig, {
          kind: 'durable',
          project: 'threadnote',
          sourceAgentClient: 'test',
          text: 'Pack round-trip preserves the memories root.',
          topic: 'pack-root',
        });

        yield* runExportPack(sourceConfig, {path: packPath});
        const importedUri = 'threadnote://user/target-user/memories/durable/projects/threadnote/pack-root.md';
        const staleTargetUri =
          'threadnote://user/target-user/memories/durable/projects/threadnote/pack-root-stale-target.md';
        const store = yield* ResourceStore;
        const sourceContent = yield* store.read(
          {account: sourceConfig.account, home: sourceHome, user: sourceConfig.user},
          'threadnote://user/source-user/memories/durable/projects/threadnote/pack-root.md',
        );
        const targetLocation = {account: targetConfig.account, home: targetHome, user: targetConfig.user};
        yield* store.write(targetLocation, staleTargetUri, sourceContent, {mode: 'create'});
        const relocate = recordMemoryRelocation(targetConfig, {
          fromContent: sourceContent,
          fromUri: importedUri,
          toContent: sourceContent,
          toUri: staleTargetUri,
        });
        yield* relocate;
        const pendingRoot = path.join(
          targetHome,
          'data',
          'local',
          'user',
          'target-user',
          'private',
          'deferred-code-anchors',
          'v1',
        );
        yield* fs.makeDirectory(pendingRoot, {recursive: true, mode: 0o700});
        yield* fs.writeFileString(path.join(pendingRoot, `${yield* sha256Hex(importedUri)}-tnca_test.json`), '{}\n', {
          mode: 0o600,
        });
        yield* runImportPack(targetConfig, {path: packPath});

        expect((yield* captureConsole(runRead(targetConfig, importedUri, {}))).output).toContain(
          'Pack round-trip preserves',
        );
        expect(
          EffectArray.filter(
            yield* fs.readDirectory(pendingRoot),
            __effectArrayValue2 => !!(name => Effect2.pipe(name, EffectString.endsWith('.json')))(__effectArrayValue2),
          ),
        ).toEqual([]);
        // An interrupted import can leave the old receipt. The next import finds the note unchanged and removes it.
        yield* relocate;
        yield* runImportPack(targetConfig, {path: packPath});
        yield* store.remove(targetLocation, importedUri);
        const staleRevival = yield* readMemoryWithRelocations(targetConfig, importedUri).pipe(Effect.exit);
        expect(Exit.isFailure(staleRevival)).toBe(true);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('holds every managed pack destination lock before importing any memory', () =>
    TestClock.withLive(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-pack-locks-'});
          const packPath = path.join(home, 'memories.threadnote-pack.json');
          const config: RuntimeConfig = {
            account: 'local',
            agentContextHome: home,
            agentId: 'threadnote',
            manifestPath: path.join(home, 'seed-manifest.yaml'),
            user: 'tester',
          };
          yield* fs.writeFileString(
            packPath,
            JSON.stringify({
              resources: [
                {content: 'first imported memory', relativeUri: 'first.md'},
                {content: 'second imported memory', relativeUri: 'second.md'},
              ],
              sourceUri: 'threadnote://user/source/memories/durable/projects/threadnote',
              version: 1,
            }),
          );
          const firstUri = 'threadnote://user/tester/memories/durable/projects/threadnote/first.md';
          const secondUri = 'threadnote://user/tester/memories/durable/projects/threadnote/second.md';
          const acquired = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          const owner = yield* withMemoryUriLocks(
            fs,
            home,
            [secondUri],
            Deferred.succeed(acquired, undefined).pipe(Effect.andThen(Deferred.await(release))),
          ).pipe(Effect.forkScoped);
          yield* Deferred.await(acquired);

          yield* Effect.gen(function* () {
            const importCompleted = yield* Deferred.make<void>();
            const importer = yield* runImportPack(config, {path: packPath}).pipe(
              Effect.ensuring(Deferred.succeed(importCompleted, undefined)),
              Effect.forkScoped,
            );
            yield* Effect.sleep(100);
            expect(yield* Deferred.isDone(importCompleted)).toBe(false);
            const store = yield* ResourceStore;
            const location = {account: config.account, home, user: config.user};
            expect(Option.isNone(yield* store.stat(location, firstUri).pipe(Effect.option))).toBe(true);
            expect(Option.isNone(yield* store.stat(location, secondUri).pipe(Effect.option))).toBe(true);

            yield* Deferred.succeed(release, undefined);
            yield* Fiber.join(importer);
            expect(yield* store.read(location, firstUri)).toBe('first imported memory');
            expect(yield* store.read(location, secondUri)).toBe('second imported memory');
          }).pipe(
            Effect.ensuring(
              Deferred.succeed(release, undefined).pipe(Effect.andThen(Fiber.await(owner)), Effect.asVoid),
            ),
          );
        }),
      ),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('imports resource-only packs without creating managed-memory URI locks', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-resource-pack-'});
        const packPath = path.join(home, 'resources.threadnote-pack.json');
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: path.join(home, 'seed-manifest.yaml'),
          user: 'tester',
        };
        yield* fs.writeFileString(
          packPath,
          JSON.stringify({
            resources: [{content: 'portable resource', relativeUri: 'guide.md'}],
            sourceUri: 'threadnote://resources/source',
            version: 1,
          }),
        );

        yield* runImportPack(config, {path: packPath, targetUri: 'threadnote://resources/imported'});

        expect(yield* fs.exists(path.join(home, 'threadnote', 'memory-locks'))).toBe(false);
        const store = yield* ResourceStore;
        expect(
          yield* store.read(
            {account: config.account, home, user: config.user},
            'threadnote://resources/imported/guide.md',
          ),
        ).toBe('portable resource');
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('validates every managed pack memory before writing and preserves pinned evidence', () =>
    TestClock.withLive(
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-native-pack-evidence-'});
          const packPath = path.join(home, 'memories.threadnote-pack.json');
          const config: RuntimeConfig = {
            account: 'local',
            agentContextHome: home,
            agentId: 'threadnote',
            manifestPath: path.join(home, 'seed-manifest.yaml'),
            user: 'tester',
          };
          const root = 'threadnote://user/tester/memories/durable/projects/threadnote';
          const sourceRoot = 'threadnote://user/source/memories/durable/projects/threadnote';
          const citedUri = `${root}/cited.md`;
          const otherUri = `${root}/other.md`;
          const location = {account: config.account, home, user: config.user};
          const store = yield* ResourceStore;
          const citation = {
            version: 1 as const,
            provider: 'github' as const,
            sourceId: 'issues',
            sourceInstanceId: Effect2.pipe('a', EffectString.repeat(64)),
            resourceUri: 'threadnote://resources/external/github/issues/docs/r-1-issue-1/pages/main/chunk-1.md',
            accessHash: Effect2.pipe('a', EffectString.repeat(64)),
            revisionHash: Effect2.pipe('a', EffectString.repeat(64)),
            contentHash: Effect2.pipe('a', EffectString.repeat(64)),
            rendererVersion: 'github-v1',
            sanitizerVersion: 'scrubber-redact-v1',
            fragmentHash: Effect2.pipe('a', EffectString.repeat(64)),
            fragmentStart: 0,
            fragmentEnd: 4,
            pinId: '12345678-1234-4234-8234-123456789abc',
            expiresAt: '2099-01-01T00:00:00.000Z',
          };
          // An import replaces a stored note only with a newer one.
          const memory = (body: string, sourceEvidence?: typeof citation, timestamp = '2026-10-10T00:00:00.000Z') =>
            formatMemoryDocument(
              'MEMORY',
              {
                kind: 'durable',
                status: 'active',
                project: 'threadnote',
                topic: 'cited',
                schemaVersion: sourceEvidence ? 8 : 7,
                sourceAgentClient: 'test',
                timestamp,
                sourceEvidence,
              },
              body,
            );
          const original = memory('Original supported claim.', citation, '2026-10-09T00:00:00.000Z');
          yield* store.write(location, citedUri, original, {mode: 'create'});
          const writePack = (resources: readonly {relativeUri: string; content: string}[], sourceUri = sourceRoot) =>
            fs.writeFileString(packPath, JSON.stringify({version: 1, sourceUri, resources}));
          const assertRejectedWithoutWrites = (expected: string) =>
            Effect.gen(function* () {
              const outcome = yield* runImportPack(config, {path: packPath}).pipe(Effect.exit);
              expect(Exit.isFailure(outcome)).toBe(true);
              expect(String(outcome)).toContain(expected);
              expect(yield* store.read(location, citedUri)).toBe(original);
              expect(Option.isNone(yield* store.stat(location, otherUri).pipe(Effect.option))).toBe(true);
            });

          yield* writePack([
            {relativeUri: 'other.md', content: memory('Other memory.')},
            {relativeUri: 'cited.md', content: memory('Legacy overwrite.')},
          ]);
          yield* assertRejectedWithoutWrites('pinned source evidence');

          yield* writePack([
            {relativeUri: 'other.md', content: memory('Other memory.')},
            {
              relativeUri: 'cited.md',
              content: `${Effect2.pipe(memory('Changed.', citation), EffectString.replace(/source_evidence: .*\n/u, 'source_evidence: {bad-json}\n'))}`,
            },
          ]);
          yield* assertRejectedWithoutWrites('source evidence');

          yield* writePack([
            {relativeUri: 'other.md', content: memory('Other memory.')},
            {
              relativeUri: 'cited.md',
              content: Effect2.pipe(
                memory('Future writer.'),
                EffectString.replace('schema_version: 7', `schema_version: ${MAX_SUPPORTED_MEMORY_SCHEMA_VERSION + 1}`),
              ),
            },
          ]);
          yield* assertRejectedWithoutWrites('newer than supported');

          const sharedSource = 'threadnote://user/source/memories/shared/default/durable/projects/threadnote';
          yield* writePack(
            [
              {relativeUri: 'other.md', content: memory('Other memory.')},
              {relativeUri: 'cited.md', content: memory('Private claim.', citation)},
            ],
            sharedSource,
          );
          const sharedOutcome = yield* runImportPack(config, {path: packPath}).pipe(Effect.exit);
          expect(Exit.isFailure(sharedOutcome)).toBe(true);
          expect(String(sharedOutcome)).toContain('private source evidence');
          expect(yield* store.read(location, citedUri)).toBe(original);
          expect(
            Option.isNone(
              yield* store
                .stat(location, 'threadnote://user/tester/memories/shared/default/durable/projects/threadnote/other.md')
                .pipe(Effect.option),
            ),
          ).toBe(true);

          yield* writePack([
            {relativeUri: 'other.md', content: memory('Other memory.')},
            {relativeUri: 'cited.md', content: memory('Edited supported claim.', citation)},
          ]);
          yield* runImportPack(config, {path: packPath});
          const imported = yield* store.read(location, citedUri);
          expect(parseMemoryDocument(citedUri, imported)?.metadata.sourceEvidence).toEqual(citation);
          expect(imported).toContain('Edited supported claim.');
          expect(yield* store.read(location, otherUri)).toContain('Other memory.');

          const legacyUri = `${root}/legacy.md`;
          const legacyCitation = {
            version: 1 as const,
            sourceId: 'notes',
            sourceInstanceId: '12345678-1234-1234-1234-123456789abc',
            vaultHash: Effect2.pipe('a', EffectString.repeat(64)),
            accessHash: Effect2.pipe('a', EffectString.repeat(64)),
            noteId: '12345678-1234-1234-1234-123456789abc',
            relativePath: 'Decision.md',
            revisionHash: Effect2.pipe('a', EffectString.repeat(64)),
            sanitizerVersion: 'scrubber-redact-v1',
            fragmentHash: Effect2.pipe('a', EffectString.repeat(64)),
            fragmentStart: 0,
            fragmentEnd: 4,
            pinId: '12345678-1234-1234-1234-123456789abc',
            expiresAt: '2099-01-01T00:00:00.000Z',
          };
          const legacy = formatMemoryDocument(
            'MEMORY',
            {
              kind: 'durable',
              status: 'active',
              project: 'threadnote',
              topic: 'legacy',
              schemaVersion: 7,
              sourceAgentClient: 'test',
              timestamp: '2026-10-09T00:00:00.000Z',
              obsidianEvidence: legacyCitation,
            },
            'Legacy supported claim.',
          );
          yield* store.write(location, legacyUri, legacy, {mode: 'create'});
          const previousOther = yield* store.read(location, otherUri);
          yield* writePack([
            {relativeUri: 'other.md', content: memory('Would mutate before failure.')},
            {relativeUri: 'legacy.md', content: memory('Would erase old pin.')},
          ]);
          expect(Exit.isFailure(yield* runImportPack(config, {path: packPath}).pipe(Effect.exit))).toBe(true);
          expect(yield* store.read(location, legacyUri)).toBe(legacy);
          expect(yield* store.read(location, otherUri)).toBe(previousOther);
        }),
      ),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );

  it.effect('retains preferred project-scope candidates alongside the global fallback', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-preferred-recall-scope-'});
        const globalRoot = path.join(home, 'data', 'local', 'resources', 'repos', 'alpha');
        const scopedRoot = path.join(home, 'data', 'local', 'resources', 'repos', 'zeta');
        yield* fs.makeDirectory(globalRoot, {recursive: true});
        yield* fs.makeDirectory(scopedRoot, {recursive: true});
        yield* Effect.forEach(
          Array.from({length: 140}, (_, index) => index),
          index =>
            fs.writeFileString(
              path.join(globalRoot, `${Effect2.pipe(String(index), EffectString.padStart(3, '0'))}.md`),
              `# Global ${index}\n\ncommon recall term`,
            ),
          {concurrency: 16},
        );
        yield* fs.writeFileString(path.join(scopedRoot, 'target.md'), '# Scoped target\n\ncommon recall term');
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: path.join(home, 'seed-manifest.yaml'),
          user: 'tester',
        };

        yield* fs.writeFileString(config.manifestPath, 'version: 1\nprojects: []\n');
        yield* loadRecallIndexData(config, {includeInactive: false});

        const result = yield* prepareRecallSections(config, {
          allowExactRescue: false,
          exactMatches: [],
          feedbackQuery: 'common recall term',
          includeInactive: false,
          limit: 5,
          passes: [],
          preferredUriScopes: ['threadnote://resources/repos/zeta'],
          query: 'common recall term',
          readRecords: () => Effect.succeed([]),
          semanticResult: Option.none(),
        });

        expect(EffectArray.map(result.expansionCandidates, candidate => candidate.uri)).toContain(
          'threadnote://resources/repos/zeta/target.md',
        );
        expect(
          EffectArray.some(result.expansionCandidates, candidate =>
            Effect2.pipe(candidate.uri, EffectString.includes('/repos/alpha/')),
          ),
        ).toBe(true);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );
});
