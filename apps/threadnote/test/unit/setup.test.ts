import {Array as EffectArray, Option as EffectOption} from 'effect';
import {it as effectIt} from '@effect/vitest';
import {Deferred, Effect, Fiber, FileSystem, PlatformError} from 'effect';
import {TestClock} from 'effect/testing';
import fc from 'fast-check';
import {describe, expect, it} from 'vitest';
import {getAgentAdapter} from '@threadnote/threadnote/agent_integration/adapters';
import type {AgentAdapter} from '@threadnote/threadnote/agent_integration/adapters/contract';
import {planAgentSurface} from '@threadnote/threadnote/agent_integration/surfaces';
import {parseContextBriefRequestV1} from '@threadnote/context/types';
import {captureConsole} from '@threadnote/threadnote/effect/console';
import {sha256Hex} from '@threadnote/platform/digest';
import {ApplicationLayer, type ApplicationServices} from '@threadnote/threadnote/effect/runtime';
import {getThreadnoteVersion} from '@threadnote/workspace/runtime-version';
import {recallIndexStatus} from '@threadnote/recall/index';
import {getRuntimeConfig} from '@threadnote/threadnote/runtime';
import {runInitManifest} from '@threadnote/threadnote/seeding';
import {
  parseSetupReceiptV1,
  SETUP_MAX_DURATION_MILLISECONDS,
  setupRecovery,
  type SetupReceiptOperationV1,
} from '@threadnote/threadnote/setup/contract';
import {
  resolveSetupScope,
  runSetup,
  runSetupWith,
  setupGraphSelection,
  SetupOperationError,
  type SetupOperationOutcome,
  type SetupOrchestratorDependencies,
} from '@threadnote/threadnote/setup/index';
import {createSetupPlan, setupOperationDefinitions} from '@threadnote/threadnote/setup/planner';
import {withSetupMutationLock} from '@threadnote/threadnote/setup/lock';
import {Path} from 'effect';
import {
  agentSurfaceTargetMatches,
  productionSetupDependencies,
  resolveSetupRuntimeConfig,
  seedSetupProject,
  setupContextBriefAnchor,
  setupContextBriefSummary,
  setupBriefIsSourceVerified,
  setupContextBriefRequest,
  setupRepositorySourceHash,
  setupSurfaceAction,
  verifySetupSourceVerificationWith,
} from '@threadnote/threadnote/setup/runtime';
import {SystemInfo} from '@threadnote/platform/system';
import {CodeGraphIndexer} from '@threadnote/graph/indexer';
import type {CodeGraphIndexOptions} from '@threadnote/graph/indexer/types';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import type {CodeGraphIndexSummary} from '@threadnote/graph/types';
import {runHooksCommand} from '@threadnote/threadnote/hook_defaults';
import {runOmpHooksInstall} from '@threadnote/threadnote/omp_hooks';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {readLocalValueEvents} from '@threadnote/threadnote/value_report/events';
import {runCommand} from '@threadnote/threadnote/utils';
import {ensureHomeManifest} from '../../src/home_manifest.js';
import {provideTestLayer} from '../helpers/effect-layer.js';

import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const run = <A, E>(effect: Effect.Effect<A, E, ApplicationServices>) => effect.pipe(provideTestLayer(ApplicationLayer));
const digest = Effect2.pipe('a', EffectString.repeat(64));
const EXPECTED_SETUP_TASK =
  'Orient this agent to the current repository architecture, durable decisions, active handoffs, and next safe step.';

describe('setup contracts', () => {
  it('rejects excess receipt fields and invalid recovery references', () => {
    const receipt = validReceipt();
    expect(() => parseSetupReceiptV1({...receipt, privateContent: 'must not be stored'})).toThrow();
    expect(() =>
      parseSetupReceiptV1({...receipt, recovery: {resumeOperationIds: ['missing'], undoOperationIds: []}}),
    ).toThrow(/unknown operation/u);
  });

  it('accepts bounded long-running setup evidence and rejects durations beyond retention', () => {
    const receipt = validReceipt();
    expect(
      parseSetupReceiptV1({
        ...receipt,
        verification: {...receipt.verification, durationMilliseconds: SETUP_MAX_DURATION_MILLISECONDS},
      }).verification?.durationMilliseconds,
    ).toBe(SETUP_MAX_DURATION_MILLISECONDS);
    expect(() =>
      parseSetupReceiptV1({
        ...receipt,
        verification: {...receipt.verification, durationMilliseconds: SETUP_MAX_DURATION_MILLISECONDS + 1},
      }),
    ).toThrow();
  });

  it('derives resume and undo independently from status and proven setup ownership', () => {
    fc.assert(
      fc.property(fc.array(fc.boolean(), {maxLength: 8, minLength: 1}), reversible => {
        const operations = EffectArray.map(
          reversible,
          (value, index) =>
            ({
              attempt: 1,
              id: `operation-${index}`,
              inputHash: digest,
              kind: 'manifest.ensure',
              ownership: 'setup-created',
              ownershipEvidence: 'successful-mutation',
              reversible: value,
              status: index % 2 === 0 ? 'applied' : 'pending',
            }) satisfies SetupReceiptOperationV1,
        );
        const recovery = setupRecovery(operations);
        expect(recovery.resumeOperationIds).toEqual(
          EffectArray.map(
            EffectArray.filter(operations, operation => operation.status === 'pending'),
            operation => operation.id,
          ),
        );
        expect(recovery.undoOperationIds).toEqual(
          EffectArray.map(
            EffectArray.reverse(EffectArray.filter(operations, operation => operation.reversible)),
            operation => operation.id,
          ),
        );
      }),
      {numRuns: 100},
    );
  });

  it('only derives undo from an operation whose successful mutation recorded setup ownership', () => {
    const operation = {
      attempt: 2,
      id: 'surface:gemini-cli',
      inputHash: digest,
      kind: 'surface.ensure',
      ownership: 'preexisting',
      reversible: true,
      status: 'already-current',
    } satisfies SetupReceiptOperationV1;
    expect(setupRecovery([operation]).undoOperationIds).toEqual([]);
  });

  it('keeps capability-equivalent adapters on the same dependency-ordered operation shape', () => {
    const gemini = getAgentAdapter('gemini-cli')!;
    const qwen = getAgentAdapter('qwen-code')!;
    const shape = (adapter: typeof gemini) =>
      EffectArray.map(setupOperationDefinitions(adapter), operation => ({
        dependencyCount: operation.dependsOn.length,
        kind: operation.kind,
        reversible: operation.reversible,
      }));
    expect(shape(gemini)).toEqual(shape(qwen));
  });

  it('treats explicit user scope as omission for compatibility setup surfaces', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('codex-cli', 'claude-code', 'cursor-desktop', 'copilot-vscode', 'omp-agent'),
        surfaceId => {
          const adapter = getAgentAdapter(surfaceId)!;
          expect(resolveSetupScope(adapter, undefined)).toEqual({scope: undefined});
          expect(resolveSetupScope(adapter, 'user')).toEqual({scope: undefined});
          for (const unsupportedScope of ['project', 'local'] as const) {
            expect(resolveSetupScope(adapter, unsupportedScope)).toMatchObject({
              error: {_tag: 'SetupOperationError'},
            });
          }
        },
      ),
      {numRuns: 25},
    );
  });

  effectIt.effect('selects the setup graph from roots, a configured project or the caller directory', () =>
    run(
      Effect.scoped(
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const fs = yield* FileSystem.FileSystem;
          const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-setup-graph-'});
          const repository = yield* fs.realPath(home);
          const config: RuntimeConfig = {
            account: 'local',
            agentContextHome: home,
            agentId: 'threadnote',
            manifestPath: `${home}/seed-manifest.yaml`,
            user: 'tester',
          };
          const select = (options: Parameters<typeof setupGraphSelection>[1]) =>
            setupGraphSelection(config, options, repository, repository, path);
          expect(yield* select({graphRoots: ['src/vs/editor/']})).toEqual({
            project: 'editor',
            roots: ['src/vs/editor'],
          });
          expect((yield* Effect.flip(select({graphRoots: ['a', 'a/']})))._tag).toBe('SetupOperationError');
          expect(yield* select({graphProject: 'core', graphRoots: ['a', 'b']})).toEqual({
            project: 'core',
            roots: ['a', 'b'],
          });
          // Without options and without configured scopes, setup builds the full repository as before.
          expect(yield* select({})).toBeUndefined();
          // A named project without roots must already be a configured scope.
          expect((yield* Effect.flip(select({graphProject: 'core'})))._tag).toBe('SetupOperationError');
          for (const root of ['/abs', '../outside', '..', '.', '', 'a\\b'])
            expect((yield* Effect.flip(select({graphRoots: [root]})))._tag).toBe('SetupOperationError');
          // A default name never replaces the roots of an existing project.
          yield* fs.writeFileString(
            config.manifestPath,
            `version: 1\nprojects:\n  - name: editor\n    path: ${repository}\n    uri: threadnote://resources/repos/editor\n    seed: []\n`,
          );
          expect((yield* Effect.flip(select({graphRoots: ['src/vs/editor']})))._tag).toBe('SetupOperationError');
          // A named project without a scope selects the full-repository graph; the stored name wins.
          expect(yield* select({graphProject: 'EDITOR'})).toEqual({project: 'editor'});
          expect(yield* select({graphProject: 'editor', graphRoots: ['src/vs/editor']})).toEqual({
            project: 'editor',
            roots: ['src/vs/editor'],
          });
        }),
      ),
    ),
  );

  it('plans managed hooks only when the adapter declares an executable strategy', () => {
    const base = getAgentAdapter('gemini-cli')!;
    const managedCatalog = {
      ...base.catalog,
      capabilities: {...base.catalog.capabilities, hooks: {status: 'managed' as const}},
    };
    const withoutStrategy = {...base, catalog: managedCatalog} satisfies AgentAdapter;
    const withStrategy = {
      ...withoutStrategy,
      hooks: {client: 'claude' as const, kind: 'legacy-client' as const},
    } satisfies AgentAdapter;
    expect(
      EffectArray.some(setupOperationDefinitions(withoutStrategy), operation => operation.kind === 'surface.hooks'),
    ).toBe(false);
    expect(
      EffectArray.some(setupOperationDefinitions(withStrategy), operation => operation.kind === 'surface.hooks'),
    ).toBe(true);
  });

  it('classifies surface actions without treating disabled or stale installs as current', () => {
    expect(setupSurfaceAction({detail: '', state: 'absent'})).toBe('install');
    expect(setupSurfaceAction({detail: '', state: 'current'})).toBe('reuse');
    expect(setupSurfaceAction({detail: '', state: 'disabled'})).toBe('repair');
    expect(setupSurfaceAction({detail: '', state: 'stale'})).toBe('repair');
    expect(setupSurfaceAction({detail: '', state: 'manual'})).toBe('unsupported');
  });

  it('matches an installed surface to the exact receipt scope and repository target', () => {
    expect(agentSurfaceTargetMatches(undefined, 'user', '/repo')).toBe(true);
    expect(agentSurfaceTargetMatches({scope: 'user'}, 'user', '/repo')).toBe(true);
    expect(agentSurfaceTargetMatches({cwd: '/repo', scope: 'project'}, 'project', '/repo')).toBe(true);
    expect(agentSurfaceTargetMatches({cwd: '/other', scope: 'project'}, 'project', '/repo')).toBe(false);
    expect(agentSurfaceTargetMatches({scope: 'user'}, 'project', '/repo')).toBe(false);
  });

  it('requires fresh, complete, non-empty repository evidence', () => {
    const brief = {
      coverage: {gaps: [], graph: {complete: true}, omissions: {graphCards: 0, graphContracts: 0}},
      graph: {cards: [{}], contracts: []},
      scope: {freshness: 'fresh', readyRepositories: 1, requestedRepositories: 1},
    } satisfies Parameters<typeof setupBriefIsSourceVerified>[0];
    expect(setupBriefIsSourceVerified(brief)).toBe(true);
    expect(setupBriefIsSourceVerified({...brief, graph: {...brief.graph, cards: [], contracts: []}})).toBe(false);
    expect(setupBriefIsSourceVerified({...brief, scope: {...brief.scope, freshness: 'stale'}})).toBe(false);
  });

  it('rejects graph evidence omitted by the projection budget', () => {
    const brief = {
      coverage: {gaps: [], graph: {complete: true}, omissions: {graphCards: 1, graphContracts: 2}},
      graph: {cards: [], contracts: []},
      scope: {freshness: 'fresh', readyRepositories: 1, requestedRepositories: 1},
    } satisfies Parameters<typeof setupBriefIsSourceVerified>[0];
    expect(setupBriefIsSourceVerified(brief)).toBe(false);
  });

  it('requires returned graph evidence even when omitted graph evidence exists', () => {
    fc.assert(
      fc.property(
        fc.nat({max: 4}),
        fc.nat({max: 4}),
        fc.nat({max: 4}),
        fc.nat({max: 4}),
        (cards, contracts, omittedCards, omittedContracts) => {
          const brief = {
            coverage: {
              gaps: [],
              graph: {complete: true},
              omissions: {graphCards: omittedCards, graphContracts: omittedContracts},
            },
            graph: {
              cards: Array.from({length: cards}, () => ({})),
              contracts: Array.from({length: contracts}, () => ({})),
            },
            scope: {freshness: 'fresh', readyRepositories: 1, requestedRepositories: 1},
          } satisfies Parameters<typeof setupBriefIsSourceVerified>[0];
          expect(setupBriefIsSourceVerified(brief)).toBe(
            cards + contracts > 0 && omittedCards === 0 && omittedContracts === 0,
          );
        },
      ),
      {numRuns: 100},
    );
  });

  it('keeps the setup verification request within the current Context Brief contract', () => {
    expect(parseContextBriefRequestV1(setupContextBriefRequest('/repository', 'verify setup')).budgetTokens).toBe(
      1_500,
    );
  });

  it('rejects graph query partiality but permits unrelated projected truncation with returned source evidence', () => {
    const brief = {
      coverage: {gaps: [], graph: {complete: true}, omissions: {graphCards: 0, graphContracts: 0}},
      graph: {cards: [{ref: `cgs_${Effect2.pipe('a', EffectString.repeat(32))}`}], contracts: []},
      output: {truncated: true},
      scope: {freshness: 'fresh', readyRepositories: 1, requestedRepositories: 1},
    } satisfies Parameters<typeof setupBriefIsSourceVerified>[0];
    expect(setupBriefIsSourceVerified(brief)).toBe(true);
    expect(
      setupBriefIsSourceVerified({...brief, coverage: {...brief.coverage, gaps: ['graph-evidence-partial']}}),
    ).toBe(false);
    expect(setupBriefIsSourceVerified({...brief, coverage: {...brief.coverage, gaps: ['graph-query-warning']}})).toBe(
      false,
    );
  });

  it('selects the first graph card as the locator anchor before verifying the exact result', () => {
    const anchor = `cgs_${Effect2.pipe('b', EffectString.repeat(32))}`;
    const request = setupContextBriefRequest('/repository', 'verify setup', 'canonical-repository', anchor);
    expect(request).toMatchObject({
      codeRefs: [anchor],
      mode: 'locate',
      scope: {callerCwd: '/repository', kind: 'repository', project: 'canonical-repository'},
    });
    const locator = {cards: [{ref: anchor}]} satisfies Parameters<typeof setupContextBriefAnchor>[0];
    const partialLocator = {
      ...locator,
      warnings: ['Graph traversal reached a configured result limit.'],
    };
    expect(setupContextBriefAnchor(partialLocator)).toBe(anchor);
    expect(setupContextBriefAnchor({cards: []})).toBeUndefined();
    const brief = {
      coverage: {gaps: [], graph: {complete: true}, omissions: {graphCards: 0, graphContracts: 0}},
      graph: {
        cards: [{symbol: {kind: 'document', line: 1, path: 'README.md', qualifiedName: 'README.md'}}, {ref: anchor}],
        contracts: [],
      },
      scope: {freshness: 'fresh', readyRepositories: 1, requestedRepositories: 1},
    } satisfies Parameters<typeof setupContextBriefSummary>[0];
    expect(setupContextBriefSummary(brief)).toBe(
      'Context Brief verified: fresh source, 2 graph cards.\nTop evidence: README.md:1 (document README.md).',
    );
    expect(
      setupBriefIsSourceVerified({
        coverage: {gaps: [], graph: {complete: true}, omissions: {graphCards: 0, graphContracts: 0}},
        graph: {cards: [{ref: anchor}], contracts: []},
        scope: {freshness: 'fresh', readyRepositories: 1, requestedRepositories: 1},
      } satisfies Parameters<typeof setupBriefIsSourceVerified>[0]),
    ).toBe(true);
  });
});

describe('setup orchestration', () => {
  effectIt.effect('uses a graph-only locator and records only the delivered setup Context Brief', () =>
    Effect.gen(function* () {
      const anchor = `cgs_${Effect2.pipe('c', EffectString.repeat(32))}`;
      const calls: string[] = [];
      const valueEvents: string[] = [];
      const result = yield* verifySetupSourceVerificationWith(
        {
          compileFinal: request =>
            Effect.sync(() => {
              calls.push(
                `final:${request.mode}:${EffectOption.getOrUndefined(EffectOption.map(EffectOption.fromNullishOr(request.codeRefs), __effectArrayJoinReceiver => EffectArray.join(__effectArrayJoinReceiver, ',')))}:${request.scope.project}`,
              );
              valueEvents.push('final-context-brief');
              return verifiedContextBrief(anchor);
            }),
          graphLocator: request =>
            Effect.sync(() => {
              calls.push(`locator:${request.mode}:${request.codeRefs?.length ?? 0}:${request.scope.project}`);
              return {
                cards: [{ref: anchor}],
                warnings: ['Graph traversal reached a configured result limit.'],
              };
            }),
          resolveProject: () => Effect.succeed('remote-less-repository'),
          sourceHash: () => Effect.succeed(digest),
        },
        '/repository',
        'verify setup',
      );
      expect(calls).toEqual([
        `locator:brief:0:remote-less-repository`,
        `final:locate:${anchor}:remote-less-repository`,
      ]);
      expect(valueEvents).toEqual(['final-context-brief']);
      expect(result.status).toBe('verified');
      expect(result.verification?.sourceVerified).toBe(true);
    }).pipe(run),
  );

  effectIt.effect('anchors the orientation brief on the guidance file and prints a summary', () =>
    Effect.gen(function* () {
      const anchor = `cgs_${Effect2.pipe('d', EffectString.repeat(32))}`;
      const codeRefs: (readonly string[] | undefined)[] = [];
      let locatorCalls = 0;
      const result = yield* verifySetupSourceVerificationWith(
        {
          compileFinal: request =>
            Effect.sync(() => {
              codeRefs.push(request.codeRefs);
              return verifiedContextBrief(anchor);
            }),
          graphLocator: () => Effect.sync(() => ++locatorCalls).pipe(Effect.as({cards: [{ref: anchor}]})),
          guidanceAnchor: () => Effect.succeed('README.md'),
          resolveProject: () => Effect.succeed('remote-less-repository'),
          sourceHash: () => Effect.succeed(digest),
        },
        '/repository',
        'verify setup',
      );
      expect(codeRefs).toEqual([['README.md']]);
      expect(locatorCalls).toBe(0);
      expect(result.finalOutput).toBe('Context Brief verified: fresh source, 1 graph card.');
    }).pipe(run),
  );

  effectIt.effect('falls back to the locator card when the guidance file is not graph evidence', () =>
    Effect.gen(function* () {
      const anchor = `cgs_${Effect2.pipe('e', EffectString.repeat(32))}`;
      const codeRefs: (readonly string[] | undefined)[] = [];
      const result = yield* verifySetupSourceVerificationWith(
        {
          compileFinal: request =>
            Effect.sync(() => {
              codeRefs.push(request.codeRefs);
              const brief = verifiedContextBrief(anchor);
              return request.codeRefs?.[0] === 'README.md'
                ? {...brief, structuredContent: {...brief.structuredContent, graph: {cards: [], contracts: []}}}
                : brief;
            }),
          graphLocator: () => Effect.succeed({cards: [{ref: anchor}]}),
          guidanceAnchor: () => Effect.succeed('README.md'),
          resolveProject: () => Effect.succeed('remote-less-repository'),
          sourceHash: () => Effect.succeed(digest),
        },
        '/repository',
        'verify setup',
      );
      expect(codeRefs).toEqual([['README.md'], [anchor]]);
      expect(result.status).toBe('verified');
    }).pipe(run),
  );

  effectIt.effect('fails when the graph-only locator cannot choose an anchor', () =>
    Effect.gen(function* () {
      let finalCompiles = 0;
      const result = yield* verifySetupSourceVerificationWith(
        {
          compileFinal: () => Effect.sync(() => ++finalCompiles).pipe(Effect.as(verifiedContextBrief(digest))),
          graphLocator: () => Effect.succeed({cards: []}),
          resolveProject: () => Effect.succeed('remote-less-repository'),
          sourceHash: () => Effect.succeed(digest),
        },
        '/repository',
        'verify setup',
      ).pipe(Effect.exit);
      expect(result._tag).toBe('Failure');
      expect(finalCompiles).toBe(0);
    }).pipe(run),
  );

  effectIt.effect('uses the user manifest for setup unless a manifest override is explicit', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-setup-runtime-'});
        const home = `${root}/home`;
        const explicitManifest = `${root}/explicit.yaml`;

        const implicit = yield* getRuntimeConfig({home});
        expect(implicit.manifestSource).toBe('bundled-example');
        expect((yield* resolveSetupRuntimeConfig(implicit)).manifestPath).toBe(`${home}/seed-manifest.yaml`);
        const explicit = yield* getRuntimeConfig({home, manifest: explicitManifest});
        expect((yield* resolveSetupRuntimeConfig(explicit)).manifestPath).toBe(explicitManifest);
      }),
    ).pipe(run),
  );

  effectIt.effect.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'uses one lock for both names of a home below a directory without write access',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-setup-mount-'}));
        const [mounts, real, link] = [`${root}/mounts`, `${root}/mounts/data`, `${root}/home`];
        yield* fs.makeDirectory(real, {recursive: true});
        yield* fs.symlink(real, link);
        yield* Effect.acquireRelease(fs.chmod(mounts, 0o555), () => fs.chmod(mounts, 0o755).pipe(Effect.ignore));
        const locks = Effect.map(fs.readDirectory(real), EffectArray.length);
        for (const home of [link, real]) expect(yield* withSetupMutationLock(home, locks)).toBe(1);
        expect(yield* locks).toBe(0);
      }).pipe(Effect.scoped, run),
  );

  effectIt.effect.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'excludes a process that cannot write next to the home, in both orders',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const parent = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-setup-access-'}));
        yield* Effect.addFinalizer(() => fs.chmod(parent, 0o755).pipe(Effect.ignore));
        const home = `${parent}/home`;
        yield* fs.makeDirectory(home);
        for (const [first, second] of [
          [0o555, 0o755],
          [0o755, 0o555],
        ] as const) {
          const order: string[] = [];
          const acquired = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          yield* fs.chmod(parent, first);
          const holder = yield* withSetupMutationLock(
            home,
            Effect.gen(function* () {
              yield* Deferred.succeed(acquired, undefined);
              yield* Deferred.await(release);
              order.push('first');
            }),
          ).pipe(Effect.forkScoped);
          yield* Deferred.await(acquired);
          yield* fs.chmod(parent, second);
          const waiter = yield* withSetupMutationLock(
            home,
            Effect.sync(() => order.push('second')),
          ).pipe(Effect.forkScoped);
          yield* Effect.sleep('200 millis');
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(waiter);
          yield* fs.chmod(parent, 0o755);
          yield* Fiber.join(holder);
          expect(order).toEqual(['first', 'second']);
        }
      }).pipe(Effect.scoped, TestClock.withLive, run),
  );

  effectIt.effect('makes the list of a home, except when it cannot write or a migration is pending', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-home-manifest-'});
        const home = `${root}/home`;
        yield* fs.makeDirectory(home);
        const load = Effect.suspend(() => getRuntimeConfig({home}).pipe(Effect.flatMap(ensureHomeManifest)));
        const before = yield* load;
        yield* fs.writeFileString(before.manifestPath, 'version: 1\nprojects: []\n# filled by setup\n');
        const after = yield* load;
        expect(after).toEqual(before);
        expect(before).toMatchObject({manifestPath: `${home}/seed-manifest.yaml`, manifestSource: 'user'});
        expect(yield* fs.readFileString(after.manifestPath)).toContain('# filled by setup');

        const readOnly: FileSystem.FileSystem = {
          ...fs,
          writeFileString: () =>
            PlatformError.systemError({_tag: 'PermissionDenied', module: 'FileSystem', method: 'writeFileString'}),
        };
        yield* fs.remove(before.manifestPath);
        const fallback = yield* load.pipe(Effect.provideService(FileSystem.FileSystem, readOnly));
        expect(fallback.manifestSource).toBe('bundled-example');

        const system = yield* SystemInfo;
        yield* fs.makeDirectory(`${root}/.openviking`);
        yield* fs.writeFileString(`${root}/.openviking/seed-manifest.yaml`, 'version: 1\nprojects: []\n');
        const migrating = yield* load.pipe(Effect.provideService(SystemInfo, {...system, homeDirectory: root}));
        expect(migrating.manifestSource).toBe('bundled-example');
        expect(yield* fs.exists(before.manifestPath)).toBe(false);
      }),
    ).pipe(run),
  );

  effectIt.effect('serializes direct manifest mutation with setup ownership inspection', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-setup-lock-'});
        const repository = `${root}/repository`;
        const home = `${root}/home`;
        const manifestPath = `${home}/manifest.yaml`;
        yield* fs.makeDirectory(repository, {recursive: true});
        yield* runCommand('git', ['init'], {cwd: repository});
        const acquired = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const holder = yield* withSetupMutationLock(
          home,
          Deferred.succeed(acquired, undefined).pipe(Effect.andThen(Deferred.await(release))),
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(acquired);
        expect(yield* fs.exists(`${home}.setup-mutation.lock`)).toBe(true);
        expect(yield* fs.exists(`${home}/locks/setup-mutation.lock`)).toBe(false);
        const mutation = yield* runInitManifest(
          {account: 'local', agentContextHome: home, agentId: 'threadnote', manifestPath, user: 'tester'},
          {path: manifestPath, repo: [repository]},
        ).pipe(Effect.forkScoped);
        yield* Effect.sleep('100 millis');
        expect(yield* fs.exists(manifestPath)).toBe(false);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(holder);
        yield* Fiber.join(mutation);
        expect(yield* fs.exists(manifestPath)).toBe(true);
      }),
    ).pipe(TestClock.withLive, run),
  );

  effectIt.effect('rolls OMP hooks back at the receipt target after the active host root changes', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseSystem = yield* SystemInfo;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-setup-omp-target-'});
        const home = `${root}/home`;
        const hostA = `${root}/agent-a`;
        const hostB = `${root}/agent-b`;
        let activeHost = hostA;
        const system = SystemInfo.of({
          ...baseSystem,
          environment: () => ({PI_CODING_AGENT_DIR: activeHost}),
          homeDirectory: home,
        });
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: `${home}/manifest.yaml`,
          user: 'tester',
        };
        const adapter = getAgentAdapter('omp-agent')!;
        const installed = yield* productionSetupDependencies
          .ensureHooks(config, adapter, true)
          .pipe(Effect.provideService(SystemInfo, system));
        if (installed.afterHash === undefined || installed.subsystemReceiptRef === undefined)
          return yield* Effect.die('Expected exact OMP hook receipt evidence.');
        activeHost = hostB;
        yield* runOmpHooksInstall({apply: true, hostRoot: hostB});
        const operation = {
          afterHash: installed.afterHash,
          attempt: 1,
          id: 'hooks:omp-agent',
          inputHash: digest,
          kind: 'surface.hooks',
          ownership: 'setup-created',
          ownershipEvidence: 'successful-mutation',
          reversible: true,
          status: 'applied',
          subsystemReceiptRef: installed.subsystemReceiptRef,
        } satisfies SetupReceiptOperationV1;
        yield* productionSetupDependencies
          .removeHooks(config, adapter, operation)
          .pipe(Effect.provideService(SystemInfo, system));
        expect(yield* fs.exists(`${hostA}/hooks/pre/threadnote.ts`)).toBe(false);
        expect(yield* fs.exists(`${hostB}/hooks/pre/threadnote.ts`)).toBe(true);
      }),
    ).pipe(run),
  );

  effectIt.effect('accepts hooks that the user turned off, and does not create or own them', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const home = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-setup-hooks-off-'});
      const system = SystemInfo.of({...(yield* SystemInfo), environment: () => ({}), homeDirectory: home});
      const config: RuntimeConfig = {
        account: 'local',
        agentContextHome: `${home}/.threadnote`,
        agentId: 'threadnote',
        manifestPath: `${home}/manifest.yaml`,
        user: 'tester',
      };
      const adapter = getAgentAdapter('cursor-desktop')!;
      const outcome = {ownership: 'preexisting', status: 'already-current'};
      yield* Effect.gen(function* () {
        yield* runHooksCommand(config, 'cursor', {apply: true, remove: true});
        expect(
          yield* productionSetupDependencies.inspectReversible(config, adapter, home, 'surface.hooks'),
        ).toMatchObject(outcome);
        expect(yield* productionSetupDependencies.ensureHooks(config, adapter, true)).toMatchObject(outcome);
        expect(yield* fs.exists(`${home}/.cursor/hooks.json`)).toBe(false);
        // Undo accepts a hook file only with the hash that setup recorded.
        yield* fs.makeDirectory(`${home}/.cursor`);
        yield* fs.writeFileString(`${home}/.cursor/hooks.json`, '{"version":1,"hooks":{}}');
        const operation = yield* productionSetupDependencies.ensureHooks(config, adapter, true);
        expect(operation.afterHash).toBe(yield* sha256Hex('{"version":1,"hooks":{}}'));
      }).pipe(Effect.provideService(SystemInfo, system));
    }).pipe(Effect.scoped, run),
  );

  effectIt.effect('targets the explicitly resolved repository for project-scoped surfaces', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-setup-target-'});
        const repository = `${root}/repository`;
        yield* fs.makeDirectory(repository, {recursive: true});
        yield* runCommand('git', ['init'], {cwd: repository});
        const adapter = getAgentAdapter('kiro-cli')!;
        const plan = yield* planAgentSurface(
          {
            account: 'local',
            agentContextHome: `${root}/home`,
            agentId: 'threadnote',
            manifestPath: `${root}/manifest.yaml`,
            user: 'tester',
          },
          adapter,
          {cwd: repository, scope: 'project'},
        );
        expect(plan.cwd).toBe(repository);
        const projectDefault = yield* planAgentSurface(
          {
            account: 'local',
            agentContextHome: `${root}/default-home`,
            agentId: 'threadnote',
            manifestPath: `${root}/default-manifest.yaml`,
            user: 'tester',
          },
          getAgentAdapter('roo-project')!,
          {cwd: repository},
        );
        expect(projectDefault.scope).toBe('project');
        expect(projectDefault.cwd).toBe(repository);
        const base = getAgentAdapter('gemini-cli')!;
        const managedWithoutStrategy = {
          ...base,
          catalog: {
            ...base.catalog,
            capabilities: {...base.catalog.capabilities, hooks: {status: 'managed' as const}},
          },
        } satisfies AgentAdapter;
        const invalid = yield* createSetupPlan({
          codeGraph: true,
          adapter: managedWithoutStrategy,
          manifestPath: `${root}/invalid-manifest.yaml`,
          projectRoot: repository,
          task: 'reject partial setup',
          threadnoteVersion: '5.0.0',
        }).pipe(Effect.flip);
        expect(invalid).toMatchObject({_tag: 'SetupOperationError'});
      }),
    ).pipe(run),
  );

  effectIt.effect('keeps seed preview valid when the manifest merge has not been applied yet', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-setup-preview-'});
        const repository = `${root}/repository`;
        const configured = `${root}/configured`;
        const manifestPath = `${root}/manifest.yaml`;
        yield* fs.makeDirectory(repository, {recursive: true});
        yield* fs.makeDirectory(configured, {recursive: true});
        yield* fs.writeFileString(
          manifestPath,
          `version: 1\nprojects:\n  - name: configured\n    path: ${configured}\n    uri: threadnote://resources/repos/configured\n    seed: []\n`,
        );
        const preview = yield* captureConsole(
          seedSetupProject(
            {
              account: 'local',
              agentContextHome: `${root}/home`,
              agentId: 'threadnote',
              manifestPath,
              user: 'tester',
            },
            repository,
            false,
          ),
        );
        expect(preview.output).toContain('after merging the repository into the manifest');
      }),
    ).pipe(run),
  );

  effectIt.effect('expands manifest project paths before selecting the setup project', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseSystem = yield* SystemInfo;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-setup-project-path-'});
        const repository = `${root}/repository`;
        const home = `${root}/threadnote-home`;
        const manifestPath = `${home}/seed-manifest.yaml`;
        const system = SystemInfo.of({...baseSystem, homeDirectory: root});
        yield* fs.makeDirectory(repository, {recursive: true});
        yield* fs.makeDirectory(home, {recursive: true});
        yield* fs.writeFileString(
          manifestPath,
          'version: 1\nprojects:\n  - name: repository\n    path: ~/repository\n' +
            '    uri: threadnote://resources/repos/repository\n    seed: []\n',
        );

        const result = yield* seedSetupProject(
          {account: 'local', agentContextHome: home, agentId: 'threadnote', manifestPath, user: 'tester'},
          repository,
          true,
        ).pipe(Effect.provideService(SystemInfo, system));

        expect(result.status).toBe('applied');
        expect(
          (yield* recallIndexStatus({account: 'local', agentContextHome: home, manifestPath, user: 'tester'}, false))
            .ready,
        ).toBe(true);
      }),
    ).pipe(run),
  );

  effectIt.effect('creates a stable plan and makes repeated apply a receipt-backed no-op', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-setup-'});
        const repository = `${root}/repository`;
        const home = `${root}/home`;
        yield* fs.makeDirectory(repository, {recursive: true});
        yield* runCommand('git', ['init'], {cwd: repository});
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: `${home}/seed-manifest.yaml`,
          user: 'tester',
        };
        const adapter = getAgentAdapter('gemini-cli')!;
        const resolvedRepository = yield* fs.realPath(repository);
        const firstPlan = yield* createSetupPlan({
          codeGraph: true,
          adapter,
          manifestPath: config.manifestPath,
          projectRoot: repository,
          task: 'verify setup',
          threadnoteVersion: '5.0.0',
        });
        const secondPlan = yield* createSetupPlan({
          codeGraph: true,
          adapter,
          manifestPath: config.manifestPath,
          projectRoot: repository,
          task: 'verify setup',
          threadnoteVersion: '5.0.0',
        });
        expect(secondPlan).toEqual(firstPlan);
        expect(
          (yield* createSetupPlan({
            codeGraph: true,
            adapter,
            manifestPath: config.manifestPath,
            projectRoot: repository,
            task: 'verify setup',
            threadnoteVersion: '5.0.1',
          })).planHash,
        ).not.toBe(firstPlan.planHash);
        yield* fs.writeFileString(`${repository}/tracked.txt`, 'source\n');
        yield* runCommand('git', ['add', 'tracked.txt'], {cwd: repository});
        yield* runCommand(
          'git',
          ['-c', 'user.name=Threadnote', '-c', 'user.email=test@example.com', 'commit', '-m', 'source'],
          {cwd: repository},
        );
        expect(
          (yield* createSetupPlan({
            codeGraph: true,
            adapter,
            manifestPath: config.manifestPath,
            projectRoot: repository,
            task: 'verify setup',
            threadnoteVersion: '5.0.0',
          })).planHash,
        ).not.toBe(firstPlan.planHash);

        const calls: string[] = [];
        const contextTasks: string[] = [];
        let inspectionFails = false;
        let surfaceInstalled = false;
        const applied = (name: string, extra: Partial<SetupOperationOutcome> = {}) =>
          Effect.sync(() => calls.push(name)).pipe(
            Effect.as({ownership: 'setup-created', status: 'applied', ...extra} as SetupOperationOutcome),
          );
        const dependencies: SetupOrchestratorDependencies<ApplicationServices> = {
          contextBrief: (_config, _projectRoot, task) =>
            Effect.gen(function* () {
              calls.push('context-brief');
              contextTasks.push(task);
              return {
                finalOutput: 'verified brief',
                ownership: 'preexisting',
                status: 'verified',
                verification: validVerification(yield* setupRepositorySourceHash(resolvedRepository)),
              } satisfies SetupOperationOutcome;
            }),
          doctor: () => applied('doctor', {ownership: 'preexisting', status: 'verified'}),
          ensureCore: () => applied('core'),
          ensureHooks: () => applied('hooks'),
          ensureManifest: () =>
            Effect.gen(function* () {
              calls.push('manifest');
              const before = (yield* fs.exists(config.manifestPath))
                ? yield* sha256Hex(yield* fs.readFileString(config.manifestPath))
                : undefined;
              yield* fs.makeDirectory(home, {recursive: true});
              const content =
                `version: 1\nprojects:\n  - name: repository\n    path: ${repository}\n` +
                '    uri: threadnote://resources/repos/repository\n    seed: []\n';
              yield* fs.writeFileString(config.manifestPath, content);
              return {
                afterHash: yield* sha256Hex(content),
                ...(before === undefined ? {} : {beforeHash: before}),
                ownership: before === undefined ? 'setup-created' : 'preexisting',
                status: 'applied',
                subsystemReceiptRef: config.manifestPath,
              } satisfies SetupOperationOutcome;
            }),
          ensureSurface: (_config, _adapter, receivedProjectRoot, apply) => {
            expect(receivedProjectRoot).toBe(resolvedRepository);
            if (!apply || surfaceInstalled)
              return Effect.succeed({
                ownership: 'preexisting',
                status: 'already-current',
              } satisfies SetupOperationOutcome).pipe(
                Effect.tap(() => Effect.sync(() => apply && calls.push('surface'))),
              );
            surfaceInstalled = true;
            return applied('surface');
          },
          indexGraph: () => applied('graph', {ownership: 'preexisting'}),
          inspectReversible: (_config, _adapter, _projectRoot, kind) =>
            inspectionFails
              ? SetupOperationError.make({message: 'inspection unavailable'})
              : kind === 'manifest.ensure'
                ? Effect.gen(function* () {
                    const beforeHash = (yield* fs.exists(config.manifestPath))
                      ? yield* sha256Hex(yield* fs.readFileString(config.manifestPath))
                      : undefined;
                    return {
                      ...(beforeHash === undefined ? {} : {beforeHash}),
                      ownership: beforeHash === undefined ? 'setup-created' : 'preexisting',
                      status: beforeHash === undefined ? 'applied' : 'already-current',
                      subsystemReceiptRef: config.manifestPath,
                    } satisfies SetupOperationOutcome;
                  })
                : Effect.succeed({
                    ownership: surfaceInstalled ? 'preexisting' : 'setup-created',
                    status: surfaceInstalled ? 'already-current' : 'applied',
                  } satisfies SetupOperationOutcome),
          removeHooks: () => applied('remove-hooks'),
          removeSurface: () =>
            Effect.sync(() => {
              calls.push('remove-surface');
              surfaceInstalled = false;
              return {ownership: 'setup-created', status: 'applied'} satisfies SetupOperationOutcome;
            }),
          seedProject: () => applied('seed', {ownership: 'preexisting'}),
        };

        const first = yield* captureConsole(
          runSetupWith(config, adapter, {apply: true, cwd: repository}, dependencies),
        );
        const firstCalls = [...calls];
        const second = yield* captureConsole(
          runSetupWith(config, adapter, {apply: true, cwd: repository}, dependencies),
        );
        expect(first.value?.status).toBe('completed');
        expect(second.value).toEqual(first.value);
        expect(calls).toEqual([...firstCalls, 'doctor', 'context-brief']);
        expect(contextTasks).toEqual([EXPECTED_SETUP_TASK, EXPECTED_SETUP_TASK]);
        expect(second.output).toContain('Setup is already complete');
        expect(second.output).toContain('verified brief');
        const firstEvents = yield* readLocalValueEvents(home);
        expect(EffectArray.filter(firstEvents, event => event.kind === 'setup')).toHaveLength(1);
        const firstLifecycle = EffectArray.filter(firstEvents, event => event.kind === 'setup-lifecycle');
        expect(EffectArray.map(firstLifecycle, event => event.phase)).toEqual(['started', 'completed']);
        expect(firstLifecycle[1]?.timeToFirstEvidenceMilliseconds).toBeGreaterThanOrEqual(0);
        expect(JSON.stringify(firstLifecycle)).not.toContain(repository);
        expect(JSON.stringify(firstLifecycle)).not.toContain('verify setup');
        const receiptFiles = yield* fs.readDirectory(`${home}/setup`);
        expect(receiptFiles).toHaveLength(1);
        expect(parseSetupReceiptV1(JSON.parse(yield* fs.readFileString(`${home}/setup/${receiptFiles[0]}`)))).toEqual(
          first.value,
        );
        const previousVersionReceipt = parseSetupReceiptV1({
          ...first.value,
          operations: EffectArray.map(first.value!.operations, operation => ({
            ...operation,
            inputHash: Effect2.pipe('b', EffectString.repeat(64)),
          })),
          planHash: Effect2.pipe('b', EffectString.repeat(64)),
          threadnoteVersion: '4.9.0',
        });
        yield* fs.writeFileString(
          `${home}/setup/${receiptFiles[0]}`,
          `${JSON.stringify(previousVersionReceipt, undefined, 2)}\n`,
        );
        const upgraded = yield* captureConsole(
          runSetupWith(config, adapter, {apply: true, cwd: repository}, dependencies),
        );
        expect(
          EffectOption.getOrUndefined(
            EffectOption.map(EffectOption.fromNullishOr(upgraded.value?.operations), __effectArrayReceiver =>
              EffectOption.getOrUndefined(
                EffectArray.findFirst(__effectArrayReceiver, operation => operation.kind === 'surface.ensure'),
              ),
            ),
          ),
        ).toMatchObject({
          ownership: 'setup-created',
          ownershipEvidence: 'successful-mutation',
        });
        const receiptBeforeInspectionFailure = yield* fs.readFileString(`${home}/setup/${receiptFiles[0]}`);
        inspectionFails = true;
        yield* fs.writeFileString(`${repository}/tracked.txt`, 'inspection changed source\n');
        const inspectionFailure = yield* captureConsole(
          runSetupWith(config, adapter, {apply: true, cwd: repository}, dependencies),
        ).pipe(Effect.exit);
        expect(inspectionFailure._tag).toBe('Failure');
        expect(yield* fs.readFileString(`${home}/setup/${receiptFiles[0]}`)).toBe(receiptBeforeInspectionFailure);
        inspectionFails = false;
        yield* fs.writeFileString(config.manifestPath, 'version: 1\nprojects: []\n');
        yield* captureConsole(runSetupWith(config, adapter, {apply: true, cwd: repository}, dependencies));
        expect(calls).toHaveLength(firstCalls.length * 3 + 2);
        expect(EffectArray.filter(yield* readLocalValueEvents(home), event => event.kind === 'setup')).toHaveLength(3);
        expect(
          parseSetupReceiptV1(JSON.parse(yield* fs.readFileString(`${home}/setup/${receiptFiles[0]}`))).status,
        ).toBe('completed');
        yield* fs.writeFileString(`${repository}/tracked.txt`, 'changed source\n');
        yield* captureConsole(runSetupWith(config, adapter, {apply: true, cwd: repository}, dependencies));
        expect(calls).toHaveLength(firstCalls.length * 4 + 2);
        expect(EffectArray.filter(yield* readLocalValueEvents(home), event => event.kind === 'setup')).toHaveLength(4);
        const undoPreview = yield* captureConsole(
          runSetupWith(config, adapter, {cwd: repository, undo: true}, dependencies),
        );
        expect(undoPreview.output).toContain('undo surface:gemini-cli');
        expect(undoPreview.output).not.toContain('undo manifest');
        expect(yield* fs.exists(config.manifestPath)).toBe(true);
        const undone = yield* captureConsole(
          runSetupWith(config, adapter, {apply: true, cwd: repository, undo: true}, dependencies),
        );
        if (undone.value === undefined) return yield* Effect.die('Expected an undo receipt.');
        expect(undone.value.status).toBe('rolled-back');
        expect(undone.value.recovery.undoOperationIds).toEqual([]);
        expect(undone.value.recovery.resumeOperationIds).toEqual(['surface:gemini-cli']);
        expect(yield* fs.exists(config.manifestPath)).toBe(true);
        expect(calls.at(-1)).toBe('remove-surface');
        expect(EffectArray.filter(yield* readLocalValueEvents(home), event => event.kind === 'setup')).toHaveLength(4);
        const rollingBack = parseSetupReceiptV1({
          // oxlint-disable-next-line effecttsgo/prefer-effect-record -- This value is not a total homogeneous readonly record accepted by Effect Record.
          ...Object.fromEntries(EffectArray.filter(Object.entries(undone.value), ([key]) => key !== 'rolledBackAt')),
          status: 'rolling-back',
        });
        yield* fs.writeFileString(`${home}/setup/${receiptFiles[0]}`, `${JSON.stringify(rollingBack, undefined, 2)}\n`);
        const finalized = yield* captureConsole(
          runSetupWith(config, adapter, {apply: true, cwd: repository, undo: true}, dependencies),
        );
        expect(finalized.value?.status).toBe('rolled-back');
        const beforeReapply = calls.length;
        const reapplied = yield* captureConsole(
          runSetupWith(config, adapter, {apply: true, cwd: repository}, dependencies),
        );
        expect(reapplied.value?.status).toBe('completed');
        expect(calls).toHaveLength(beforeReapply + firstCalls.length);
        expect(yield* fs.exists(config.manifestPath)).toBe(true);
        expect(EffectArray.filter(yield* readLocalValueEvents(home), event => event.kind === 'setup')).toHaveLength(5);
        expect(
          EffectArray.map(
            EffectArray.filter(yield* readLocalValueEvents(home), event => event.kind === 'setup-lifecycle'),
            event => event.phase,
          ),
        ).toEqual([
          'started',
          'completed',
          'started',
          'completed',
          'started',
          'failed',
          'started',
          'completed',
          'started',
          'completed',
          'started',
          'completed',
        ]);
        const beforeGraphOff = calls.length;
        const withoutGraph = yield* captureConsole(
          runSetupWith({...config, codeGraph: 'off'}, adapter, {apply: true, cwd: repository}, dependencies),
        );
        expect(withoutGraph.value?.status).toBe('completed');
        expect(EffectArray.drop(calls, beforeGraphOff)).not.toContain('graph');
      }),
    ).pipe(TestClock.withLive, run),
  );

  effectIt.effect('stops before the first change when git is not installed', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-setup-no-git-'});
      const system = yield* SystemInfo;
      const config = yield* getRuntimeConfig({home: `${root}/.threadnote`});
      const error = yield* runSetup(config, getAgentAdapter('cursor-desktop')!, {apply: true, cwd: root}).pipe(
        Effect.provideService(
          SystemInfo,
          SystemInfo.of({...system, environment: () => ({PATH: ''}), homeDirectory: root}),
        ),
        Effect.flip,
      );
      expect(error).toMatchObject({
        message: expect.stringMatching(/^Setup, .* need git, .*Install git\..*\nThen run this command again\.$/u),
      });
      expect(yield* fs.exists(`${root}/.threadnote`)).toBe(false);
    }).pipe(Effect.scoped, run),
  );

  effectIt.effect('undo names what it removes, what stays, and how to remove the rest', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-setup-undo-'}));
      yield* runCommand('git', ['init'], {cwd: root});
      const configAt = (home: string): RuntimeConfig => ({
        account: 'local',
        agentContextHome: `${root}/${home}`,
        agentId: 'threadnote',
        manifestPath: `${root}/${home}/seed-manifest.yaml`,
        user: 'tester',
      });
      const created = () => Effect.succeed<SetupOperationOutcome>({ownership: 'setup-created', status: 'applied'});
      const existing = () => Effect.succeed<SetupOperationOutcome>({ownership: 'preexisting', status: 'applied'});
      let ensureSurface = created;
      const dependencies: SetupOrchestratorDependencies<ApplicationServices> = {
        contextBrief: () =>
          Effect.map(setupRepositorySourceHash(root), hash => ({
            ownership: 'preexisting',
            status: 'verified',
            verification: validVerification(hash),
          })),
        doctor: existing,
        ensureCore: created,
        ensureHooks: created,
        ensureManifest: existing,
        ensureSurface: () => ensureSurface(),
        indexGraph: existing,
        inspectReversible: created,
        removeHooks: created,
        removeSurface: () => Effect.die('Undo cannot remove one connection of this kind.'),
        seedProject: existing,
      };
      const setup = (options: {readonly apply?: boolean; readonly undo?: boolean}, home = 'home') =>
        Effect.map(
          captureConsole(
            runSetupWith(configAt(home), getAgentAdapter('cursor-desktop')!, {cwd: root, ...options}, dependencies),
          ),
          result => result.output,
        );
      /** Two later setups of a complete one: of the same version, and of a new version. */
      const correctTwice = Effect.fn('test.correctTwice')(function* (home: string) {
        ensureSurface = existing;
        expect(yield* setup({apply: true}, home)).not.toContain('already complete');
        const sameVersion = yield* setup({undo: true}, home);
        const directory = `${root}/${home}/setup`;
        const file = `${directory}/${(yield* fs.readDirectory(directory))[0]}`;
        const receipt = parseSetupReceiptV1(JSON.parse(yield* fs.readFileString(file)));
        const earlier = parseSetupReceiptV1({
          ...receipt,
          operations: EffectArray.map(receipt.operations, operation => ({...operation, inputHash: digest})),
          planHash: digest,
          threadnoteVersion: '4.9.0',
        });
        yield* fs.writeFileString(file, JSON.stringify(earlier));
        yield* setup({apply: true}, home);
        return [sameVersion, yield* setup({undo: true}, home)];
      });
      yield* setup({apply: true});
      const stays =
        'Undo does not remove the Cursor MCP entry, instructions and skills. To remove them, run: threadnote uninstall';
      const preview = yield* setup({undo: true});
      expect(EffectString.split(preview, stays)).toHaveLength(2);
      for (const output of yield* correctTwice('home')) {
        expect(output).toContain(stays);
        expect(output).not.toContain('undo surface');
      }
      const undone = yield* setup({apply: true, undo: true});
      expect(undone).toContain('Removed: the Cursor hooks');
      expect(undone).not.toContain('repository list');
      expect(EffectString.split(undone, stays)).toHaveLength(2);
      expect(yield* setup({undo: true})).toContain(stays);
      // The undo left the connection of setup, so a new setup and undo say it again.
      yield* setup({apply: true});
      expect(yield* setup({undo: true})).toContain(stays);
      // A connection from before the first setup is not of setup.
      yield* setup({apply: true}, 'other');
      for (const output of yield* correctTwice('other')) expect(output).not.toContain(stays);
    }).pipe(TestClock.withLive, Effect.scoped, run),
  );

  effectIt.effect('resumes failures without replaying mutations or claiming ambiguous ownership', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-setup-resume-'});
        const repository = `${root}/repository`;
        const home = `${root}/home`;
        yield* fs.makeDirectory(repository, {recursive: true});
        yield* runCommand('git', ['init'], {cwd: repository});
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: `${home}/manifest.yaml`,
          user: 'tester',
        };
        const adapter = getAgentAdapter('gemini-cli')!;
        const calls: string[] = [];
        let graphAttempts = 0;
        const applied = (name: string, status: SetupOperationOutcome['status'] = 'applied') =>
          Effect.sync(() => calls.push(name)).pipe(
            Effect.as({ownership: 'preexisting', status} satisfies SetupOperationOutcome),
          );
        const dependencies: SetupOrchestratorDependencies<ApplicationServices> = {
          contextBrief: () =>
            applied('context-brief', 'verified').pipe(
              Effect.map(outcome => ({
                ...outcome,
                verification: {
                  contextBriefHash: digest,
                  durationMilliseconds: 1,
                  freshness: 'fresh' as const,
                  graphCards: 1,
                  graphContracts: 0,
                  readyRepositories: 1 as const,
                  repositorySourceHash: digest,
                  requestedRepositories: 1 as const,
                  sourceVerified: true as const,
                },
              })),
            ),
          doctor: () => applied('doctor', 'verified'),
          ensureCore: () => applied('core'),
          ensureHooks: () => applied('hooks'),
          ensureManifest: () => applied('manifest'),
          ensureSurface: () =>
            Effect.sync(() => calls.push('surface')).pipe(
              Effect.as({
                ownership: 'preexisting',
                status: 'applied',
                supportedAgentReuse: true,
              } satisfies SetupOperationOutcome),
            ),
          indexGraph: () =>
            Effect.gen(function* () {
              calls.push('graph');
              graphAttempts += 1;
              if (graphAttempts === 1) return yield* SetupOperationError.make({message: 'graph unavailable'});
              return {ownership: 'preexisting', status: 'applied'} satisfies SetupOperationOutcome;
            }),
          inspectReversible: (_config, _adapter, _projectRoot, kind) =>
            Effect.sync(() =>
              calls.includes(kind === 'manifest.ensure' ? 'manifest' : 'surface')
                ? ({ownership: 'preexisting', status: 'already-current'} satisfies SetupOperationOutcome)
                : ({ownership: 'setup-created', status: 'applied'} satisfies SetupOperationOutcome),
            ),
          removeHooks: () => applied('remove-hooks'),
          removeSurface: () => applied('remove-surface'),
          seedProject: () => applied('seed'),
        };

        const first = yield* captureConsole(
          runSetupWith(config, adapter, {apply: true, cwd: repository}, dependencies),
        ).pipe(Effect.exit);
        expect(first._tag).toBe('Failure');
        const receiptName = (yield* fs.readDirectory(`${home}/setup`))[0];
        const failed = parseSetupReceiptV1(JSON.parse(yield* fs.readFileString(`${home}/setup/${receiptName}`)));
        expect(failed.status).toBe('failed');
        expect(failed.recovery.resumeOperationIds).toEqual(['graph', 'doctor', 'context-brief']);
        expect(failed.recovery.undoOperationIds).toEqual([]);

        const completed = yield* captureConsole(
          runSetupWith(config, adapter, {apply: true, cwd: repository}, dependencies),
        );
        expect(completed.value?.status).toBe('completed');
        expect(completed.value?.recovery.undoOperationIds).toEqual([]);
        expect(completed.value?.supportedAgentReuse).toBe(1);
        expect(calls).toEqual(['core', 'manifest', 'seed', 'surface', 'graph', 'graph', 'doctor', 'context-brief']);
        const events = yield* readLocalValueEvents(home);
        expect(EffectArray.filter(events, event => event.kind === 'setup')).toEqual([
          expect.objectContaining({completed: 1, supportedAgentReuse: 1}),
        ]);
        expect(
          EffectArray.map(
            EffectArray.filter(events, event => event.kind === 'setup-lifecycle'),
            event => event.phase,
          ),
        ).toEqual(['started', 'failed', 'started', 'completed']);
      }),
    ).pipe(TestClock.withLive, run),
  );

  effectIt.effect('a resumed setup installs again only what is gone, and records who created it', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-setup-removed-'}));
      yield* runCommand('git', ['init'], {cwd: root});
      type Item = 'manifest' | 'surface' | 'hooks';
      const scenario = Effect.fn('test.resumedSetup')(function* (
        name: string,
        before: Partial<Record<Item, 'current' | 'stale'>>,
        /** What happens between the stopped setup and the next one. */
        change: Partial<Record<Item, 'stale' | undefined>>,
      ) {
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: `${root}/${name}`,
          agentId: 'threadnote',
          codeGraph: 'off',
          manifestPath: `${root}/${name}/seed-manifest.yaml`,
          user: 'tester',
        };
        let items: Partial<Record<Item, 'current' | 'stale'>> = before;
        const installed: string[] = [];
        let doctorRuns = 0;
        const inspect = (item: Item) =>
          Effect.sync((): SetupOperationOutcome => ({
            ownership: items[item] === undefined ? 'setup-created' : 'preexisting',
            status: items[item] === 'current' && item !== 'manifest' ? 'already-current' : 'applied',
          }));
        const ensure = (item: Item) => () =>
          inspect(item).pipe(
            Effect.tap(() =>
              Effect.sync(() => {
                installed.push(item);
                items = {...items, [item]: 'current'};
              }),
            ),
          );
        const preexisting = (status: 'applied' | 'verified') => () =>
          Effect.succeed<SetupOperationOutcome>({ownership: 'preexisting', status});
        const dependencies: SetupOrchestratorDependencies<ApplicationServices> = {
          contextBrief: () =>
            Effect.map(setupRepositorySourceHash(root), hash => ({
              ownership: 'preexisting',
              status: 'verified',
              verification: validVerification(hash),
            })),
          doctor: () =>
            Effect.suspend(() => {
              doctorRuns += 1;
              return doctorRuns === 1
                ? SetupOperationError.make({message: 'A check failed.'})
                : preexisting('verified')();
            }),
          ensureCore: preexisting('applied'),
          ensureHooks: ensure('hooks'),
          ensureManifest: ensure('manifest'),
          ensureSurface: ensure('surface'),
          indexGraph: preexisting('applied'),
          inspectReversible: (_config, _adapter, _projectRoot, kind) =>
            inspect(kind === 'manifest.ensure' ? 'manifest' : kind === 'surface.ensure' ? 'surface' : 'hooks'),
          removeHooks: preexisting('applied'),
          removeSurface: preexisting('applied'),
          seedProject: preexisting('applied'),
        };
        const setup = captureConsole(
          runSetupWith(config, getAgentAdapter('claude-code')!, {apply: true, cwd: root}, dependencies),
        );
        expect((yield* Effect.exit(setup))._tag).toBe('Failure');
        installed.length = 0;
        items = {...items, ...change};
        const receipt = (yield* setup).value!;
        expect(receipt.status).toBe('completed');
        const ownership = EffectArray.flatMap(receipt.operations, ({kind, ownership: owner}) =>
          kind === 'manifest.ensure' || kind === 'surface.ensure' || kind === 'surface.hooks' ? [owner] : [],
        );
        return {installed, ownership, undo: receipt.recovery.undoOperationIds};
      });

      const own = 'setup-created';
      const other = 'preexisting';
      // Nothing changed: the resume installs nothing, and each owner stays.
      expect(yield* scenario('kept', {manifest: 'current', surface: 'current', hooks: 'current'}, {})).toEqual({
        installed: [],
        ownership: [other, other, other],
        undo: [],
      });
      expect(yield* scenario('kept-surface', {manifest: 'current', hooks: 'current'}, {})).toMatchObject({
        installed: [],
        ownership: [other, own, other],
      });
      // An uninstall between the two runs: the new setup creates all that is gone.
      const gone = {surface: undefined, hooks: undefined};
      expect(yield* scenario('removed', {manifest: 'current'}, gone)).toEqual({
        installed: ['surface', 'hooks'],
        ownership: [other, own, own],
        undo: ['hooks:claude-code'],
      });
      expect(
        yield* scenario('removed-old', {manifest: 'current', surface: 'current', hooks: 'current'}, gone),
      ).toMatchObject({
        installed: ['surface', 'hooks'],
        undo: ['hooks:claude-code'],
      });
      // A part is gone: setup corrects the item, and the owner stays.
      expect(yield* scenario('stale', {manifest: 'current', hooks: 'current'}, {surface: 'stale'})).toMatchObject({
        installed: ['surface'],
        ownership: [other, own, other],
      });
      expect(
        yield* scenario('stale-old', {manifest: 'current', surface: 'current', hooks: 'current'}, {surface: 'stale'}),
      ).toMatchObject({installed: ['surface'], ownership: [other, other, other]});
    }).pipe(TestClock.withLive, Effect.scoped, run),
  );

  effectIt.effect('re-delivers crash-window evidence and records a failed replay before retry', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-setup-crash-window-'});
        const repository = `${root}/repository`;
        const home = `${root}/home`;
        yield* fs.makeDirectory(repository, {recursive: true});
        yield* runCommand('git', ['init'], {cwd: repository});
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: home,
          agentId: 'threadnote',
          manifestPath: `${home}/manifest.yaml`,
          user: 'tester',
        };
        const adapter = getAgentAdapter('gemini-cli')!;
        const resolvedRepository = yield* fs.realPath(repository);
        const task = EXPECTED_SETUP_TASK;
        const threadnoteVersion = yield* getThreadnoteVersion();
        const plan = yield* createSetupPlan({
          codeGraph: true,
          adapter,
          manifestPath: config.manifestPath,
          projectRoot: resolvedRepository,
          scope: 'user',
          task,
          threadnoteVersion,
        });
        const receiptId = yield* sha256Hex(
          JSON.stringify({projectRoot: resolvedRepository, scope: 'user', surfaceId: adapter.catalog.id}),
        );
        const receiptPath = `${home}/setup/${adapter.catalog.id}-${Effect2.pipe(receiptId, EffectString.slice(0, 16))}.json`;
        const verification = validVerification(yield* setupRepositorySourceHash(resolvedRepository));
        const operations = EffectArray.map(plan.operations, operation => ({
          attempt: 1,
          id: operation.id,
          inputHash: operation.inputHash,
          kind: operation.kind,
          ownership: 'preexisting' as const,
          reversible: operation.reversible,
          status: operation.kind === 'context-brief.verify' ? ('verified' as const) : ('already-current' as const),
        }));
        const pending = parseSetupReceiptV1({
          operations,
          planHash: plan.planHash,
          receiptId,
          recovery: setupRecovery(operations),
          scope: 'user',
          startedAt: '2026-09-17T11:59:00.000Z',
          status: 'pending',
          surfaceId: adapter.catalog.id,
          threadnoteVersion: plan.threadnoteVersion,
          type: 'threadnote-setup-receipt',
          updatedAt: '2026-09-17T12:00:00.000Z',
          verification,
          version: 1,
        });
        yield* fs.makeDirectory(`${home}/setup`, {recursive: true});
        yield* fs.writeFileString(receiptPath, `${JSON.stringify(pending)}\n`);
        let executions = 0;
        let briefAttempts = 0;
        const unexpected = () =>
          Effect.sync(() => {
            executions += 1;
            return {ownership: 'preexisting', status: 'applied'} satisfies SetupOperationOutcome;
          });
        const dependencies: SetupOrchestratorDependencies<ApplicationServices> = {
          contextBrief: () =>
            Effect.gen(function* () {
              executions += 1;
              briefAttempts += 1;
              if (briefAttempts === 1) return yield* SetupOperationError.make({message: 'brief replay interrupted'});
              return {
                finalOutput: 're-delivered verified brief',
                ownership: 'preexisting',
                status: 'verified',
                verification,
              } satisfies SetupOperationOutcome;
            }),
          doctor: unexpected,
          ensureCore: unexpected,
          ensureHooks: unexpected,
          ensureManifest: unexpected,
          ensureSurface: unexpected,
          indexGraph: unexpected,
          inspectReversible: () => Effect.succeed({ownership: 'preexisting', status: 'already-current'}),
          removeHooks: unexpected,
          removeSurface: unexpected,
          seedProject: unexpected,
        };
        const interrupted = yield* captureConsole(
          runSetupWith(config, adapter, {apply: true, cwd: repository}, dependencies),
        ).pipe(Effect.exit);
        expect(interrupted._tag).toBe('Failure');
        const failed = parseSetupReceiptV1(JSON.parse(yield* fs.readFileString(receiptPath)));
        expect(failed.status).toBe('failed');
        expect(failed.verification).toBeUndefined();
        expect(
          EffectOption.getOrUndefined(
            EffectArray.findFirst(failed.operations, operation => operation.kind === 'context-brief.verify'),
          )?.status,
        ).toBe('failed');
        const completed = yield* captureConsole(
          runSetupWith(config, adapter, {apply: true, cwd: repository}, dependencies),
        );
        expect(completed.value?.status).toBe('completed');
        expect(completed.value?.verification).toEqual(verification);
        expect(completed.output).toContain('re-delivered verified brief');
        expect(executions).toBe(2);
        expect(EffectArray.filter(yield* readLocalValueEvents(home), event => event.kind === 'setup')).toHaveLength(1);
      }),
    ).pipe(TestClock.withLive, run),
  );
});

function validVerification(repositorySourceHash = digest) {
  return {
    contextBriefHash: digest,
    durationMilliseconds: 10,
    freshness: 'fresh' as const,
    graphCards: 1,
    graphContracts: 0,
    readyRepositories: 1 as const,
    repositorySourceHash,
    requestedRepositories: 1 as const,
    sourceVerified: true as const,
  };
}

function verifiedContextBrief(anchor: string) {
  return {
    text: 'verified brief',
    structuredContent: {
      coverage: {gaps: [], graph: {complete: true}, omissions: {graphCards: 0, graphContracts: 0}},
      graph: {cards: [{ref: anchor}], contracts: []},
      scope: {freshness: 'fresh', readyRepositories: 1, requestedRepositories: 1},
    },
  };
}

describe('setup graph vectors', () => {
  effectIt.effect('skips symbol vectors for a large repository without a terminal and prints the build command', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseSystem = yield* SystemInfo;
        const root = yield* fs.makeTempDirectoryScoped({prefix: 'threadnote-setup-large-vectors-'});
        const repository = `${root}/repository`;
        yield* fs.makeDirectory(repository, {recursive: true});
        yield* runCommand('git', ['init', '-q'], {cwd: repository});
        const identity = yield* resolveRepositoryIdentity(repository);
        const config: RuntimeConfig = {
          account: 'local',
          agentContextHome: `${root}/home`,
          agentId: 'threadnote',
          manifestPath: `${root}/manifest.yaml`,
          user: 'tester',
        };
        const requests: CodeGraphIndexOptions[] = [];
        const summary: CodeGraphIndexSummary = {
          diagnostics: [],
          durationMs: 1,
          identity,
          reusedFiles: 0,
          skippedFiles: 0,
          semantic: {state: 'not-requested'},
          snapshot: {
            id: `cgsn_${Effect2.pipe('e', EffectString.repeat(40))}`,
            repositoryId: identity.repositoryId,
            worktreeId: identity.worktreeId,
            commit: identity.headCommit,
            extractorSet: 'fixture',
            dirty: false,
            fileCount: 40_000,
            symbolCount: 900_000,
            edgeCount: 1,
            state: 'ready',
            completedAt: '2026-11-01T00:00:00.000Z',
          },
        };
        const result = yield* captureConsole(
          productionSetupDependencies.indexGraph(config, repository, true).pipe(
            Effect.provideService(
              CodeGraphIndexer,
              CodeGraphIndexer.of({
                index: request => Effect.sync(() => void requests.push(request)).pipe(Effect.as(summary)),
                ensureCommit: () => Effect.die('unexpected ensure'),
              }),
            ),
            Effect.provideService(SystemInfo, SystemInfo.of({...baseSystem, stdinIsTTY: false})),
          ),
        );
        expect(result.value?.status).toBe('applied');
        // Setup stays structural-only; the gate decides about vectors after promotion.
        expect(EffectArray.map(requests, request => request.vectorPolicy)).toEqual(['off']);
        expect(result.output).toContain('900,000 symbols');
        expect(result.output).toContain('estimated disk about');
        expect(result.output).toContain('Symbol vectors skipped: no interactive terminal.');
        expect(result.output).toContain('threadnote graph index --wait-vectors');
      }),
    ).pipe(TestClock.withLive, run),
  );
});

function validReceipt() {
  return {
    completedAt: '2026-09-17T12:00:00.000Z',
    operations: [
      {
        attempt: 1,
        id: 'context-brief',
        inputHash: digest,
        kind: 'context-brief.verify',
        ownership: 'preexisting',
        reversible: false,
        status: 'verified',
      },
    ],
    planHash: digest,
    receiptId: digest,
    recovery: {resumeOperationIds: [], undoOperationIds: []},
    startedAt: '2026-09-17T11:59:00.000Z',
    status: 'completed',
    surfaceId: 'gemini-cli',
    threadnoteVersion: '5.0.0-local.g123',
    type: 'threadnote-setup-receipt',
    updatedAt: '2026-09-17T12:00:00.000Z',
    verification: validVerification(),
    version: 1,
  } as const;
}
