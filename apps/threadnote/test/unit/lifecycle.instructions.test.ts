import {Array as EffectArray, Option as EffectOption} from 'effect';
import {TestError} from '@threadnote/testing/test-error';
import {provideTestLayer} from '../helpers/effect-layer.js';
import {writeReleaseExecutable} from '../helpers/release-executable.js';
import {expect, it} from '@effect/vitest';
import {Effect, FileSystem, Path} from 'effect';
import {describe} from 'vitest';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {LocalModelRuntime} from '@threadnote/inference/engine/local-model-runtime';
import {installCommandShim, renderCommandShim} from '@threadnote/threadnote/command-shim';
import {activateStandaloneRelease} from '@threadnote/threadnote/installations';
import {runCommandEffect} from '@threadnote/platform/command';
import {ApplicationLayer} from '@threadnote/threadnote/effect/runtime';
import {SystemInfo} from '@threadnote/platform/system';
import {runInstall} from '@threadnote/threadnote/lifecycle';
import {BUILTIN_MODEL_MANIFESTS, CORE_EMBEDDING_MODEL_ID} from '@threadnote/inference/models/builtin';
import {LocalModelStore, type LocalModelStoreShape} from '@threadnote/inference/models/store';
import {readModelSelection, writeModelSelection} from '@threadnote/inference/models/selection';
import {loadRecallIndexData} from '@threadnote/recall/index';
import {ensureVectorIndex, loadRecallVectorAuthorizationKey} from '@threadnote/recall/vector-index';
import {vectorIndexGenerationReadiness} from '@threadnote/recall/vector/semantic-read';
import type {RuntimeConfig} from '@threadnote/workspace/config';

const embeddingManifest = EffectOption.getOrUndefined(
  EffectArray.findFirst(BUILTIN_MODEL_MANIFESTS, model => model.id === CORE_EMBEDDING_MODEL_ID),
)!;

describe('agent instruction lifecycle', () => {
  it.effect(
    'core install from source leaves launchers and host instruction surfaces untouched',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const system = yield* SystemInfo;
          const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-instructions-'});
          const userHome = path.join(root, 'user');
          const threadnoteHome = path.join(userHome, '.threadnote');
          const config: RuntimeConfig = {
            account: 'local',
            agentContextHome: threadnoteHome,
            agentId: 'threadnote',
            manifestPath: path.join(threadnoteHome, 'seed-manifest.yaml'),
            user: 'tester',
          };
          yield* writeModelSelection(threadnoteHome, {
            purposes: {recall: 'qwen3-embedding-0.6b-q8'},
            roles: {},
            version: 1,
          });
          const testSystem = SystemInfo.of({
            ...system,
            environment: () => ({...system.environment(), NVM_DIR: undefined, NVM_HOME: undefined}),
            homeDirectory: userHome,
          });
          const modelPath = path.join(threadnoteHome, 'models', 'embedding', embeddingManifest.id, 'fixture.gguf');
          const installation = {
            bytes: embeddingManifest.size,
            installed: true,
            modelId: embeddingManifest.id,
            partialBytes: 0,
            path: modelPath,
            verified: true,
          };
          const modelStore = LocalModelStore.of({
            install: () => Effect.succeed({...installation, resumed: false, sourceUrl: 'fixture://embedding'}),
            path: () => modelPath,
            remove: () => Effect.succeed(false),
            status: () => Effect.succeed(installation),
            verify: () => Effect.succeed(installation),
          } satisfies LocalModelStoreShape);
          const modelRuntime = LocalModelRuntime.of({
            diagnostics: Effect.succeed({backend: 'fake', buildType: 'prebuilt', cpuMathCores: 4}),
            embedMany: ({inputs, manifest}) =>
              Effect.succeed(
                EffectArray.map(inputs, () => [1, ...new Array<number>((manifest.dimensions ?? 1) - 1).fill(0)]),
              ),
            generate: () => Effect.die(TestError.make({message: 'Unexpected generation'})),
            rerank: () => Effect.die(TestError.make({message: 'Unexpected reranking'})),
          });
          const commandShim = path.join(userHome, '.local', 'bin', 'threadnote');
          const legacyCursorRule = path.join(userHome, '.cursor', 'rules', 'threadnote.md');
          const legacyCursorMdcRule = path.join(userHome, '.cursor', 'rules', 'threadnote.mdc');
          yield* fs.makeDirectory(path.dirname(legacyCursorRule), {recursive: true});
          const legacyCursorContent = EffectArray.join(
            [
              'Preserve this user-authored note.',
              '',
              '<!-- BEGIN THREADNOTE USER INSTRUCTIONS -->',
              'Stale Threadnote instructions.',
              '<!-- END THREADNOTE USER INSTRUCTIONS -->',
            ],
            '\n',
          );
          const legacyCursorMdcContent = EffectArray.join(
            [
              '---',
              'alwaysApply: true',
              '---',
              '<!-- BEGIN THREADNOTE USER INSTRUCTIONS -->',
              'Stale Threadnote instructions.',
              '<!-- END THREADNOTE USER INSTRUCTIONS -->',
            ],
            '\n',
          );
          yield* fs.writeFileString(legacyCursorRule, legacyCursorContent);
          yield* fs.writeFileString(legacyCursorMdcRule, legacyCursorMdcContent);
          const staleShimContent = EffectArray.join(
            [
              '#!/usr/bin/env bash',
              '# Generated by threadnote',
              'THREADNOTE_ROOT=/stale/nvm/versions/node/v22.21.1/lib/node_modules/threadnote',
            ],
            '\n',
          );
          if (system.platform !== 'win32') {
            yield* fs.makeDirectory(path.dirname(commandShim), {recursive: true});
            yield* fs.writeFileString(commandShim, staleShimContent, {mode: 0o755});
          }
          const unlisted = {...config, manifestSource: 'bundled-example' as const};
          const homeList = path.join(threadnoteHome, 'seed-manifest.yaml');
          const installed = yield* captureConsole(runInstall(unlisted, {printCompletion: false, start: false})).pipe(
            Effect.provideService(SystemInfo, testSystem),
            Effect.provideService(LocalModelStore, modelStore),
            Effect.provideService(LocalModelRuntime, modelRuntime),
          );

          // Setup makes the list of a new home. A home with notes gets it with its new index.
          expect(yield* fs.exists(homeList)).toBe(false);
          expect(installed.output).toContain('Building lexical recall index from canonical documents.');
          expect(installed.output).toContain(
            'Building lexical recall index: 0/0 changed document(s) indexed (100%; 0 canonical document(s) scanned).',
          );
          expect(installed.output).toContain(
            'Writing lexical recall postings: 0/0 changed document(s) (100%), 0 stale document(s) removed.',
          );
          expect(installed.output).toContain('Activating lexical recall index with 0 document(s).');
          expect(installed.output).toContain('Document embeddings queued for idle background work.');
          expect(installed.output).toContain('Model: qwen3-embedding-0.6b-q8.');
          expect((yield* readModelSelection(threadnoteHome)).roles.embedding).toBe(embeddingManifest.id);
          expect((yield* readModelSelection(threadnoteHome)).purposes?.recall).toBe('qwen3-embedding-0.6b-q8');
          expect(installed.output).not.toContain('Preparing vector recall index');
          expect(installed.output).not.toContain('Activating vector recall index');
          if (system.platform !== 'win32') expect(yield* fs.readFileString(commandShim)).toBe(staleShimContent);
          expect(installed.output).not.toContain('Wrote command launcher');
          expect(installed.output).toContain('WARN this Threadnote has no standalone executable');
          expect(installed.output).not.toContain('agent instructions');
          expect(yield* fs.exists(path.join(userHome, '.codex', 'AGENTS.md'))).toBe(false);
          expect(yield* fs.exists(path.join(userHome, '.claude', 'CLAUDE.md'))).toBe(false);
          expect(yield* fs.exists(path.join(userHome, '.copilot', 'instructions', 'threadnote.instructions.md'))).toBe(
            false,
          );
          expect(yield* fs.readFileString(legacyCursorRule)).toBe(legacyCursorContent);
          expect(yield* fs.readFileString(legacyCursorMdcRule)).toBe(legacyCursorMdcContent);

          const seededIndex = yield* loadRecallIndexData(config, {includeInactive: false, memoryIds: []});
          yield* ensureVectorIndex(config, embeddingManifest, seededIndex.candidates, {
            corpusGeneration: seededIndex.generation,
          }).pipe(
            Effect.provideService(LocalModelStore, modelStore),
            Effect.provideService(LocalModelRuntime, modelRuntime),
          );
          const authorizationKey = yield* loadRecallVectorAuthorizationKey(config);
          expect(
            yield* vectorIndexGenerationReadiness(
              threadnoteHome,
              embeddingManifest,
              seededIndex.generation,
              authorizationKey,
            ),
          ).toBe('current');
          const qwenManifest = EffectOption.getOrUndefined(
            EffectArray.findFirst(BUILTIN_MODEL_MANIFESTS, model => model.id === 'qwen3-embedding-0.6b-q8'),
          )!;
          expect(
            yield* vectorIndexGenerationReadiness(
              threadnoteHome,
              qwenManifest,
              seededIndex.generation,
              authorizationKey,
            ),
          ).toBe('missing');
          const memories = path.join(threadnoteHome, 'data', config.account, 'user', config.user, 'memories');
          yield* fs.makeDirectory(path.join(memories, 'preferences'), {recursive: true});
          yield* fs.writeFileString(path.join(memories, 'preferences', 'tone.md'), 'Short answers.\n');
          const reinstalled = yield* captureConsole(runInstall(unlisted, {start: false})).pipe(
            Effect.provideService(SystemInfo, testSystem),
            Effect.provideService(LocalModelStore, modelStore),
            Effect.provideService(LocalModelRuntime, modelRuntime),
          );
          expect(yield* fs.exists(homeList)).toBe(true);
          expect(reinstalled.output).toContain('Document embeddings queued for idle background work.');
          expect(reinstalled.output).toMatch(/Install complete\..* threadnote setup claude --apply/u);
          // The install scripts print the next step themselves.
          const scripted = yield* captureConsole(runInstall(config, {skipRecallIndexes: true, start: false})).pipe(
            Effect.provideService(SystemInfo, {
              ...testSystem,
              environment: () => ({...testSystem.environment(), THREADNOTE_INSTALL_SCRIPT: '1'}),
            }),
            Effect.provideService(LocalModelStore, modelStore),
            Effect.provideService(LocalModelRuntime, modelRuntime),
          );
          expect(scripted.output).toContain('Install complete.');
          expect(scripted.output).not.toContain('threadnote setup');
          expect(reinstalled.output).toContain('Model: qwen3-embedding-0.6b-q8.');

          if (system.platform !== 'win32') {
            const missingTargetShim = path.join(root, 'missing-target-threadnote');
            yield* fs.writeFileString(missingTargetShim, yield* renderCommandShim(path.join(root, 'missing-package')), {
              mode: 0o755,
            });
            const missingTarget = yield* runCommandEffect('/bin/bash', [missingTargetShim, 'recall'], {
              allowFailure: true,
            });
            expect(missingTarget.exitCode).toBe(127);
            expect(missingTarget.stderr).toContain('Threadnote standalone executable is missing');
            expect(missingTarget.stderr).not.toContain('Cannot find module');
          }
        }),
      ).pipe(provideTestLayer(ApplicationLayer)),
    30_000,
  );

  it.effect('preserves an unmanaged launcher even when its body mentions the managed marker', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const system = yield* SystemInfo;
        if (system.platform === 'win32') return;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-unmanaged-shim-'});
        const binDirectory = path.join(root, 'bin');
        const installRoot = path.join(root, 'install');
        const releaseRoot = path.join(installRoot, 'versions', '4.6.3');
        const commandShim = path.join(binDirectory, 'threadnote');
        const content = '#!/usr/bin/env bash\necho "Generated by threadnote is documentation, not ownership"\n';
        yield* fs.makeDirectory(binDirectory, {recursive: true});
        yield* fs.makeDirectory(releaseRoot, {recursive: true});
        yield* fs.writeFileString(path.join(releaseRoot, 'release.json'), '{"version":"4.6.3"}\n');
        yield* writeReleaseExecutable(releaseRoot, system.platform);
        yield* fs.writeFileString(commandShim, content, {mode: 0o755});
        const testSystem = SystemInfo.of({
          ...system,
          environment: () => ({
            ...system.environment(),
            THREADNOTE_BIN_DIR: binDirectory,
            THREADNOTE_INSTALL_ROOT: installRoot,
          }),
          homeDirectory: root,
        });
        yield* activateStandaloneRelease(releaseRoot, false).pipe(Effect.provideService(SystemInfo, testSystem));

        const result = yield* captureConsole(installCommandShim(false)).pipe(
          Effect.provideService(SystemInfo, testSystem),
        );

        expect(result.output).toContain(`WARN not overwriting unmanaged command launcher: ${commandShim}`);
        expect(yield* fs.readFileString(commandShim)).toBe(content);
      }),
    ).pipe(provideTestLayer(ApplicationLayer)),
  );
});
