import {cryptoLayer} from '@threadnote/platform/crypto';
import {TestCommandExecutorLayer, TestSystemInfoLayer} from '../helpers/system-layer.js';
import {execFileSync} from '@threadnote/testing/node-child-process';
import {mkdirSync, rmSync, writeFileSync} from '@threadnote/testing/node-fs';
import {join} from '@threadnote/testing/node-path';
import {TestError} from '@threadnote/testing/test-error';
import {CommandExecutor} from '@threadnote/platform/command';
import {CODE_GRAPH_GIT_WORKTREE_REGISTRATION_WORKER_ARGUMENT} from '@threadnote/threadnote/worker_protocol';
import * as BunServices from '@effect/platform-bun/BunServices';
import {it as effectIt} from '@effect/vitest';
import {Array as EffectArray, Clock, Duration, Effect, Fiber, FileSystem, Layer, Path, Queue, Ref} from 'effect';
import {TestClock} from 'effect/testing';
import {describe, expect} from 'vitest';
import {
  CODE_GRAPH_INDEX_COMPLETION_DRAIN_GAP_MILLISECONDS,
  CODE_GRAPH_INDEX_COMPLETION_DRAIN_MILLISECONDS,
  CODE_GRAPH_INDEX_COMPLETION_DRAIN_SLICE_MILLISECONDS,
  drainCodeGraphAfterBuild,
  makeCodeGraphLifecycleOpportunityRunner,
  releaseRemovedWorktreeViews,
  runCodeGraphLifecycleOpportunity,
  type CodeGraphLifecycleOpportunityTarget,
} from '@threadnote/graph/lifecycle/opportunity';
import type {
  CodeGraphMaintenanceCoordinatorShape,
  CodeGraphRoutineMaintenanceTick,
} from '@threadnote/graph/maintenance/coordinator';
import type {CodeGraphRoutineMaintenanceResult} from '@threadnote/graph/store/models';
import {recordVerifiedCodeGraphLocalAssociation} from '@threadnote/graph/local_provenance';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {CodeGraphStore, type CodeGraphStoreShape} from '@threadnote/graph/store';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

const platformServicesLayer = Layer.merge(BunServices.layer, cryptoLayer);

describe('code graph lifecycle opportunities', () => {
  effectIt.layer(
    Layer.merge(cryptoLayer, TestCommandExecutorLayer).pipe(
      Layer.provideMerge(TestSystemInfoLayer),
      Layer.provideMerge(BunServices.layer),
    ),
  )(layerIt => {
    /**
     * A repository with linked worktree views. `removed` runs `git worktree remove`; `unmounted` deletes only the
     * folder; `scoped` adds a scoped view of the first worktree.
     */
    const releaseFixture = (
      prefix: string,
      folder: 'present' | 'removed' | 'unmounted',
      options: {readonly count?: number; readonly scoped?: boolean} = {},
    ) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const root = yield* fs.makeTempDirectoryScoped({prefix});
        const home = join(root, 'home');
        const repository = join(root, 'repository');
        mkdirSync(home, {recursive: true});
        mkdirSync(repository, {recursive: true});
        const git = (...args: string[]) => execFileSync('git', ['-C', repository, ...args], {stdio: 'pipe'});
        git('init', '-q');
        git('config', 'user.name', 'Threadnote Test');
        git('config', 'user.email', 'threadnote-test@example.invalid');
        writeFileSync(join(repository, 'file.txt'), 'source\n');
        git('add', 'file.txt');
        git('commit', '-qm', 'initial');
        const anchor = yield* resolveRepositoryIdentity(repository);
        const entries = [];
        for (let index = 0; index < (options.count ?? 1); index += 1) {
          const linked = join(root, `linked-${index}`);
          git('worktree', 'add', '-q', '--detach', linked);
          const identity = yield* resolveRepositoryIdentity(linked);
          yield* recordVerifiedCodeGraphLocalAssociation(home, identity);
          entries.push({identity, linked});
        }
        if (folder === 'removed') {
          for (const entry of entries) rmSync(entry.linked, {force: true, recursive: true});
          git('worktree', 'prune');
        }
        if (folder === 'unmounted') for (const entry of entries) rmSync(entry.linked, {force: true, recursive: true});
        const identity = entries[0].identity;
        const views = yield* Ref.make([
          ...EffectArray.map(entries, entry => ({
            repositoryId: entry.identity.repositoryId,
            snapshotId: 'cgsn_view',
            worktreeId: entry.identity.worktreeId,
          })),
          ...(options.scoped === true
            ? [
                {
                  repositoryId: identity.repositoryId,
                  scopeId: 'scope',
                  snapshotId: 'cgsn_scoped',
                  worktreeId: identity.worktreeId,
                },
              ]
            : []),
        ]);
        const store = viewListingStore({loadActiveViewIdentities: () => Ref.get(views)});
        const calls = yield* Ref.make(0);
        const workerCalls = yield* Ref.make(0);
        const command = yield* CommandExecutor;
        const countingCommand = CommandExecutor.of({
          execute: command.execute,
          executeBytes: (executable, args, commandOptions) =>
            Ref.update(
              workerCalls,
              count => count + (args.includes(CODE_GRAPH_GIT_WORKTREE_REGISTRATION_WORKER_ARGUMENT) ? 1 : 0),
            ).pipe(Effect.andThen(command.executeBytes!(executable, args, commandOptions))),
          executeStreaming: command.executeStreaming,
        });
        // Signal when the effect starts a gap sleep, so the test steps the clock only after it is registered.
        const gapSleeps = yield* Queue.unbounded<void>();
        const clock = yield* Clock.Clock;
        const signalingClock = Object.assign(Object.create(clock), {
          sleep: (duration: Duration.Duration) =>
            (Duration.toMillis(duration) === CODE_GRAPH_INDEX_COMPLETION_DRAIN_GAP_MILLISECONDS
              ? Queue.offer(gapSleeps, undefined)
              : Effect.void
            ).pipe(Effect.andThen(clock.sleep(duration))),
        });
        const release = (coordinator: CodeGraphMaintenanceCoordinatorShape) =>
          releaseRemovedWorktreeViews(
            coordinator,
            {anchorIdentity: anchor, checkoutId: identity.checkoutId, databasePath: join(home, 'graph.sqlite')},
            home,
          ).pipe(
            Effect.provideService(CodeGraphStore, store),
            Effect.provideService(CommandExecutor, countingCommand),
            Effect.provideService(Clock.Clock, signalingClock),
          );
        const coordinator = (kick: (call: number) => Effect.Effect<CodeGraphRoutineMaintenanceResult>) =>
          ({
            kickOrdinary: () => Effect.die('unexpected lane'),
            kickReconciliation: () => Ref.updateAndGet(calls, count => count + 1).pipe(Effect.flatMap(kick)),
            kickResidual: () => Effect.die('unexpected lane'),
            request: () => Effect.die('unexpected lane'),
            tick: () => Effect.die('unexpected lane'),
          }) satisfies CodeGraphMaintenanceCoordinatorShape;
        return {calls, coordinator, gapSleeps, release, views, workerCalls};
      });
    const removedPage = {
      cleanup: 'removed-worktree-view',
      expiredLeases: 0,
      remaining: true,
      retiredSnapshots: 1,
      rowsDeleted: 0,
      state: 'completed',
    } as const;
    /** Advance the clock by one gap each time the double signals, after the fiber has reached its sleep. */
    const stepGaps = (signals: Queue.Queue<void>, count: number) =>
      Effect.forEach(
        EffectArray.range(1, count),
        () =>
          Queue.take(signals).pipe(
            Effect.andThen(Effect.yieldNow),
            Effect.andThen(TestClock.adjust(`${CODE_GRAPH_INDEX_COMPLETION_DRAIN_GAP_MILLISECONDS} millis`)),
          ),
        {discard: true},
      );

    layerIt.effect('makes no maintenance call when no worktree folder is missing', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* releaseFixture('threadnote-release-present-', 'present');
          yield* fixture.release(fixture.coordinator(() => Effect.succeed(removedPage)));
          expect(yield* Ref.get(fixture.calls)).toBe(0);
        }),
      ),
    );

    layerIt.effect('makes no maintenance call for a missing folder that Git still registers', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* releaseFixture('threadnote-release-unmounted-', 'unmounted');
          yield* fixture.release(fixture.coordinator(() => Effect.succeed(removedPage)));
          expect(yield* Ref.get(fixture.calls)).toBe(0);
        }),
      ),
    );

    layerIt.effect('retries a busy writer inside the budget and stops once nothing is missing', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* releaseFixture('threadnote-release-busy-', 'removed');
          const fiber = yield* fixture
            .release(
              fixture.coordinator(call =>
                call < 3
                  ? Effect.succeed({reason: 'writer-busy', state: 'deferred'} as const)
                  : Ref.set(fixture.views, []).pipe(Effect.as(removedPage)),
              ),
            )
            .pipe(Effect.forkChild);
          yield* stepGaps(fixture.gapSleeps, 2);
          yield* Fiber.join(fiber);
          expect(yield* Ref.get(fixture.calls)).toBe(3);
          expect(yield* Ref.get(fixture.views)).toEqual([]);
        }),
      ),
    );

    layerIt.effect('releases a full and a scoped view of one worktree when each page removes one view', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* releaseFixture('threadnote-release-scoped-', 'removed', {scoped: true});
          yield* fixture.release(
            fixture.coordinator(() => Ref.update(fixture.views, views => views.slice(1)).pipe(Effect.as(removedPage))),
          );
          expect(yield* Ref.get(fixture.calls)).toBe(2);
          expect(yield* Ref.get(fixture.views)).toEqual([]);
        }),
      ),
    );

    layerIt.effect('keeps releasing after one completed page without progress', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fixture = yield* releaseFixture('threadnote-release-transient-', 'removed');
          const idlePage = {...removedPage, cleanup: 'none', retiredSnapshots: 0} as const;
          const fiber = yield* fixture
            .release(
              fixture.coordinator(call =>
                call === 1 ? Effect.succeed(idlePage) : Ref.set(fixture.views, []).pipe(Effect.as(removedPage)),
              ),
            )
            .pipe(Effect.forkChild);
          yield* stepGaps(fixture.gapSleeps, 1);
          yield* Fiber.join(fiber);
          expect(yield* Ref.get(fixture.calls)).toBe(2);
          expect(yield* Ref.get(fixture.views)).toEqual([]);
        }),
      ),
    );

    layerIt.effect(
      'starts one authority observation before the first page when the first group is releasable',
      () =>
        Effect.scoped(
          Effect.gen(function* () {
            const fixture = yield* releaseFixture('threadnote-release-many-', 'removed', {count: 33});
            const workersAtFirstPage = yield* Ref.make(-1);
            yield* fixture.release(
              fixture.coordinator(() =>
                Ref.get(fixture.workerCalls).pipe(
                  Effect.flatMap(count => Ref.set(workersAtFirstPage, count)),
                  Effect.andThen(Ref.set(fixture.views, [])),
                  Effect.as(removedPage),
                ),
              ),
            );
            expect(yield* Ref.get(workersAtFirstPage)).toBe(1);
          }),
        ),
      120_000,
    );
  });

  effectIt.layer(Layer.merge(platformServicesLayer, TestSystemInfoLayer))(layerIt => {
    layerIt.effect('services a pending reconciliation directly on a cold one-shot opportunity', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const threadnoteHome = yield* fs.makeTempDirectoryScoped({
            prefix: 'threadnote-lifecycle-opportunity-cold-',
          });
          const calls = yield* Ref.make<readonly CodeGraphRoutineMaintenanceTick[]>([]);
          const unexpected = (operation: string) =>
            Effect.die(TestError.make({message: `pending opportunity unexpectedly called ${operation}`}));
          const maintenance: CodeGraphMaintenanceCoordinatorShape = {
            kickOrdinary: () => unexpected('ordinary maintenance'),
            kickReconciliation: input =>
              Ref.update(calls, current => [...current, input]).pipe(
                Effect.as({
                  cleanup: 'removed-worktree-view',
                  expiredLeases: 0,
                  remaining: true,
                  retiredSnapshots: 1,
                  rowsDeleted: 0,
                  state: 'completed',
                } as const),
              ),
            kickResidual: () => unexpected('residual maintenance'),
            request: () => unexpected('detached maintenance'),
            tick: () => unexpected('rotating maintenance'),
          };
          const targets: readonly CodeGraphLifecycleOpportunityTarget[] = [
            {checkoutId: Effect2.pipe('0', EffectString.repeat(64)), databasePath: '/database/healthy'},
            {
              anchorPath: '/repository/live-anchor',
              checkoutId: Effect2.pipe('f', EffectString.repeat(64)),
              databasePath: '/database/missing-view',
              reconciliationPending: true,
            },
          ];

          const result = yield* runCodeGraphLifecycleOpportunity({
            maintenance,
            opportunity: 'diagnostics',
            targets,
            threadnoteHome,
          });

          expect(result).toMatchObject({checkoutId: Effect2.pipe('f', EffectString.repeat(64)), state: 'completed'});
          expect(yield* Ref.get(calls)).toEqual([
            expect.objectContaining({
              anchorPath: '/repository/live-anchor',
              automaticTail: false,
              checkoutId: Effect2.pipe('f', EffectString.repeat(64)),
              databasePath: '/database/missing-view',
              joinActive: false,
            }),
          ]);
        }),
      ),
    );

    layerIt.effect('persists cold rotation when an earlier pending database makes no progress', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const threadnoteHome = yield* fs.makeTempDirectoryScoped({
            prefix: 'threadnote-lifecycle-opportunity-cursor-',
          });
          const firstCheckoutId = Effect2.pipe('0', EffectString.repeat(64));
          const secondCheckoutId = Effect2.pipe('1', EffectString.repeat(64));
          const calls = yield* Ref.make<readonly string[]>([]);
          const unexpected = (operation: string) =>
            Effect.die(TestError.make({message: `pending opportunity unexpectedly called ${operation}`}));
          const maintenance: CodeGraphMaintenanceCoordinatorShape = {
            kickOrdinary: () => unexpected('ordinary maintenance'),
            kickReconciliation: input =>
              Ref.update(calls, current => [...current, input.checkoutId]).pipe(
                Effect.as(
                  input.checkoutId === firstCheckoutId
                    ? ({
                        cleanup: 'none',
                        expiredLeases: 0,
                        remaining: false,
                        retiredSnapshots: 0,
                        rowsDeleted: 0,
                        state: 'completed',
                      } as const)
                    : ({
                        cleanup: 'removed-worktree-view',
                        expiredLeases: 0,
                        remaining: true,
                        retiredSnapshots: 1,
                        rowsDeleted: 0,
                        state: 'completed',
                      } as const),
                ),
              ),
            kickResidual: () => unexpected('residual maintenance'),
            request: () => unexpected('detached maintenance'),
            tick: () => unexpected('rotating maintenance'),
          };
          const targets: readonly CodeGraphLifecycleOpportunityTarget[] = [
            {
              anchorPath: '/repository/unprovable-anchor',
              checkoutId: firstCheckoutId,
              databasePath: '/database/unprovable-missing-view',
              reconciliationPending: true,
            },
            {
              anchorPath: '/repository/actionable-anchor',
              checkoutId: secondCheckoutId,
              databasePath: '/database/actionable-missing-view',
              reconciliationPending: true,
            },
          ];
          const cursorRoot = path.join(threadnoteHome, 'locks', 'indexes', 'code-graph', 'lifecycle-opportunities');
          const strandedTemporary = path.join(cursorRoot, '.diagnostics.cursor-v1.json.tmp');
          yield* fs.makeDirectory(cursorRoot, {recursive: true});
          yield* fs.writeFileString(strandedTemporary, 'stranded publication');

          const firstProcess = makeCodeGraphLifecycleOpportunityRunner();
          const first = yield* firstProcess({
            maintenance,
            opportunity: 'diagnostics',
            targets,
            threadnoteHome,
          });
          const secondProcess = makeCodeGraphLifecycleOpportunityRunner();
          const second = yield* secondProcess({
            maintenance,
            opportunity: 'diagnostics',
            targets,
            threadnoteHome,
          });

          expect(first).toMatchObject({checkoutId: firstCheckoutId, result: {cleanup: 'none'}, state: 'completed'});
          expect(second).toMatchObject({
            checkoutId: secondCheckoutId,
            result: {cleanup: 'removed-worktree-view'},
            state: 'completed',
          });
          expect(yield* Ref.get(calls)).toEqual([firstCheckoutId, secondCheckoutId]);
          const cursor = yield* fs.readFileString(path.join(cursorRoot, 'diagnostics.cursor-v1.json'));
          expect(cursor).not.toContain('/database/');
          expect(cursor).not.toContain('/repository/');
          expect(yield* fs.exists(strandedTemporary)).toBe(false);
        }),
      ),
    );

    layerIt.effect('rotates every explicit lane for one unprovable pending database across fresh processes', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const threadnoteHome = yield* fs.makeTempDirectoryScoped({
            prefix: 'threadnote-lifecycle-opportunity-sole-pending-',
          });
          const calls = yield* Ref.make<readonly string[]>([]);
          const record = (lane: string) =>
            Ref.update(calls, current => [...current, lane]).pipe(Effect.as(emptyMaintenanceResult()));
          const maintenance: CodeGraphMaintenanceCoordinatorShape = {
            kickOrdinary: () => record('ordinary'),
            kickReconciliation: () => record('reconciliation'),
            kickResidual: () => record('residual'),
            request: () =>
              Effect.die(TestError.make({message: 'foreground opportunity unexpectedly detached maintenance'})),
            tick: () =>
              Effect.die(TestError.make({message: 'pending opportunity unexpectedly used process-local rotation'})),
          };
          const target: CodeGraphLifecycleOpportunityTarget = {
            anchorPath: '/repository/unprovable-anchor',
            checkoutId: Effect2.pipe('4', EffectString.repeat(64)),
            databasePath: '/database/unprovable-missing-view',
            reconciliationPending: true,
          };

          for (let index = 0; index < 3; index += 1) {
            const freshProcess = makeCodeGraphLifecycleOpportunityRunner();
            yield* freshProcess({
              maintenance,
              opportunity: 'status',
              targets: [target],
              threadnoteHome,
            });
          }

          expect(yield* Ref.get(calls)).toEqual(['reconciliation', 'ordinary', 'residual']);
        }),
      ),
    );

    layerIt.effect('services a healthy sibling while one pending database remains unprovable', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const threadnoteHome = yield* fs.makeTempDirectoryScoped({
            prefix: 'threadnote-lifecycle-opportunity-healthy-sibling-',
          });
          const calls = yield* Ref.make<readonly string[]>([]);
          const record = (lane: string, input: CodeGraphRoutineMaintenanceTick) =>
            Ref.update(calls, current => [...current, `${lane}:${input.checkoutId[0]}`]).pipe(
              Effect.as(emptyMaintenanceResult()),
            );
          const maintenance: CodeGraphMaintenanceCoordinatorShape = {
            kickOrdinary: input => record('ordinary', input),
            kickReconciliation: input => record('reconciliation', input),
            kickResidual: input => record('residual', input),
            request: () =>
              Effect.die(TestError.make({message: 'foreground opportunity unexpectedly detached maintenance'})),
            tick: () =>
              Effect.die(TestError.make({message: 'pending opportunity unexpectedly used process-local rotation'})),
          };
          const targets: readonly CodeGraphLifecycleOpportunityTarget[] = [
            {
              anchorPath: '/repository/unprovable-anchor',
              checkoutId: Effect2.pipe('5', EffectString.repeat(64)),
              databasePath: '/database/unprovable-missing-view',
              reconciliationPending: true,
            },
            {checkoutId: Effect2.pipe('6', EffectString.repeat(64)), databasePath: '/database/healthy'},
          ];

          for (let index = 0; index < 5; index += 1) {
            const freshProcess = makeCodeGraphLifecycleOpportunityRunner();
            yield* freshProcess({maintenance, opportunity: 'catalog', targets, threadnoteHome});
          }

          expect(yield* Ref.get(calls)).toEqual([
            'reconciliation:5',
            'ordinary:5',
            'ordinary:6',
            'residual:5',
            'residual:6',
          ]);
        }),
      ),
    );

    layerIt.effect('rotates diagnostics through later anchored databases without a pending-view signal', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const threadnoteHome = yield* fs.makeTempDirectoryScoped({
            prefix: 'threadnote-lifecycle-opportunity-diagnostics-sweep-',
          });
          const calls = yield* Ref.make<readonly string[]>([]);
          const unexpected = (operation: string) =>
            Effect.die(TestError.make({message: `diagnostics sweep unexpectedly called ${operation}`}));
          const maintenance: CodeGraphMaintenanceCoordinatorShape = {
            kickOrdinary: () => unexpected('ordinary maintenance before reconciliation sweep'),
            kickReconciliation: input =>
              Ref.update(calls, current => [...current, input.checkoutId]).pipe(Effect.as(emptyMaintenanceResult())),
            kickResidual: () => unexpected('residual maintenance before reconciliation sweep'),
            request: () => unexpected('detached maintenance'),
            tick: () => unexpected('process-local rotation'),
          };
          const targets: readonly CodeGraphLifecycleOpportunityTarget[] = [
            {
              anchorPath: '/repository/first-anchor',
              checkoutId: Effect2.pipe('7', EffectString.repeat(64)),
              databasePath: '/database/first',
            },
            {
              anchorPath: '/repository/later-anchor',
              checkoutId: Effect2.pipe('8', EffectString.repeat(64)),
              databasePath: '/database/later-hidden-candidate',
            },
          ];

          for (let index = 0; index < 2; index += 1) {
            const freshProcess = makeCodeGraphLifecycleOpportunityRunner();
            yield* freshProcess({maintenance, opportunity: 'diagnostics', targets, threadnoteHome});
          }

          expect(yield* Ref.get(calls)).toEqual([
            Effect2.pipe('7', EffectString.repeat(64)),
            Effect2.pipe('8', EffectString.repeat(64)),
          ]);
        }),
      ),
    );

    layerIt.effect('keeps healthy status opportunities free of durable cursor writes', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const threadnoteHome = yield* fs.makeTempDirectoryScoped({
            prefix: 'threadnote-lifecycle-opportunity-healthy-status-',
          });
          const unexpected = (operation: string) =>
            Effect.die(TestError.make({message: `healthy status unexpectedly called ${operation}`}));
          const maintenance: CodeGraphMaintenanceCoordinatorShape = {
            kickOrdinary: () => unexpected('direct ordinary maintenance'),
            kickReconciliation: () => unexpected('direct reconciliation'),
            kickResidual: () => unexpected('direct residual maintenance'),
            request: () => unexpected('detached maintenance'),
            tick: () => Effect.succeed(emptyMaintenanceResult()),
          };
          const target: CodeGraphLifecycleOpportunityTarget = {
            anchorPath: '/repository/healthy-anchor',
            checkoutId: Effect2.pipe('9', EffectString.repeat(64)),
            databasePath: '/database/healthy',
          };

          yield* makeCodeGraphLifecycleOpportunityRunner()({
            maintenance,
            opportunity: 'status',
            targets: [target],
            threadnoteHome,
          });

          expect(
            yield* fs.exists(
              path.join(
                threadnoteHome,
                'locks',
                'indexes',
                'code-graph',
                'lifecycle-opportunities',
                'status.cursor-v1.json',
              ),
            ),
          ).toBe(false);
        }),
      ),
    );

    layerIt.effect('advances durable rotation before claimed maintenance crashes', () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const threadnoteHome = yield* fs.makeTempDirectoryScoped({
            prefix: 'threadnote-lifecycle-opportunity-crash-',
          });
          const firstCheckoutId = Effect2.pipe('2', EffectString.repeat(64));
          const secondCheckoutId = Effect2.pipe('3', EffectString.repeat(64));
          const calls = yield* Ref.make<readonly string[]>([]);
          const unexpected = (operation: string) =>
            Effect.die(TestError.make({message: `pending opportunity unexpectedly called ${operation}`}));
          const shared = {
            kickOrdinary: () => unexpected('ordinary maintenance'),
            kickResidual: () => unexpected('residual maintenance'),
            request: () => unexpected('detached maintenance'),
            tick: () => unexpected('rotating maintenance'),
          } satisfies Omit<CodeGraphMaintenanceCoordinatorShape, 'kickReconciliation'>;
          const targets: readonly CodeGraphLifecycleOpportunityTarget[] = [
            {
              anchorPath: '/repository/crashing-anchor',
              checkoutId: firstCheckoutId,
              databasePath: '/database/crashing-missing-view',
              reconciliationPending: true,
            },
            {
              anchorPath: '/repository/recovery-anchor',
              checkoutId: secondCheckoutId,
              databasePath: '/database/recovery-missing-view',
              reconciliationPending: true,
            },
          ];
          const firstProcess = makeCodeGraphLifecycleOpportunityRunner();
          const firstExit = yield* firstProcess({
            maintenance: {
              ...shared,
              kickReconciliation: input =>
                Ref.update(calls, current => [...current, input.checkoutId]).pipe(
                  Effect.andThen(Effect.die(TestError.make({message: 'simulated process crash after cursor claim'}))),
                ),
            },
            opportunity: 'diagnostics',
            targets,
            threadnoteHome,
          }).pipe(Effect.exit);

          const secondProcess = makeCodeGraphLifecycleOpportunityRunner();
          const second = yield* secondProcess({
            maintenance: {
              ...shared,
              kickReconciliation: input =>
                Ref.update(calls, current => [...current, input.checkoutId]).pipe(
                  Effect.as({
                    cleanup: 'removed-worktree-view',
                    expiredLeases: 0,
                    remaining: true,
                    retiredSnapshots: 1,
                    rowsDeleted: 0,
                    state: 'completed',
                  } as const),
                ),
            },
            opportunity: 'diagnostics',
            targets,
            threadnoteHome,
          });

          expect(firstExit._tag).toBe('Failure');
          expect(second).toMatchObject({
            checkoutId: secondCheckoutId,
            result: {cleanup: 'removed-worktree-view'},
            state: 'completed',
          });
          expect(yield* Ref.get(calls)).toEqual([firstCheckoutId, secondCheckoutId]);
        }),
      ),
    );

    layerIt.effect(
      'drains after a build until work runs out, a page defers, cache cleanup starts, or the budget ends',
      () =>
        Effect.gen(function* () {
          const page = (cleanup: 'file-blob-cache' | 'none' | 'retired-snapshot', remaining = true) =>
            ({...emptyMaintenanceResult(), cleanup, remaining, rowsDeleted: 1}) as const;
          const pagesPerSlice = 5;
          const drain = (pages: readonly CodeGraphRoutineMaintenanceResult[], pagesInSlice = pagesPerSlice) =>
            Effect.gen(function* () {
              const kicks = yield* Ref.make(0);
              const unexpected = () => Effect.die(TestError.make({message: 'unexpected maintenance lane'}));
              const fiber = yield* drainCodeGraphAfterBuild(
                {
                  kickOrdinary: () =>
                    Ref.getAndUpdate(kicks, count => count + 1).pipe(
                      Effect.map(count => pages[Math.min(count, pages.length - 1)] ?? emptyMaintenanceResult()),
                      Effect.delay(`${CODE_GRAPH_INDEX_COMPLETION_DRAIN_SLICE_MILLISECONDS / pagesInSlice} millis`),
                    ),
                  kickReconciliation: unexpected,
                  kickResidual: unexpected,
                  request: unexpected,
                  tick: unexpected,
                },
                {checkoutId: Effect2.pipe('7', EffectString.repeat(64)), databasePath: '/database/drain'},
                '/home/drain',
              ).pipe(Effect.forkChild);
              yield* TestClock.adjust(`${CODE_GRAPH_INDEX_COMPLETION_DRAIN_MILLISECONDS * 2} millis`);
              expect(yield* Fiber.join(fiber)).toBe(yield* Ref.get(kicks));
              return yield* Ref.get(kicks);
            });

          // A page that made no progress stops the drain.
          expect(yield* drain([{...emptyMaintenanceResult(), remaining: true}])).toBe(1);
          // A lease page reports no cleanup but more work; the drain continues through it to the retired rows.
          expect(yield* drain([page('none'), page('retired-snapshot'), page('retired-snapshot', false)])).toBe(3);
          expect(yield* drain([page('retired-snapshot'), {reason: 'writer-busy', state: 'deferred'}])).toBe(2);
          expect(yield* drain([page('retired-snapshot'), page('file-blob-cache')])).toBe(2);
          const slices = Math.ceil(
            CODE_GRAPH_INDEX_COMPLETION_DRAIN_MILLISECONDS /
              (CODE_GRAPH_INDEX_COMPLETION_DRAIN_SLICE_MILLISECONDS +
                CODE_GRAPH_INDEX_COMPLETION_DRAIN_GAP_MILLISECONDS),
          );
          // Fast pages run back to back for one slice before each pause.
          expect(yield* drain([page('retired-snapshot')])).toBe(slices * pagesPerSlice);
          // A page that fills a slice is always followed by a pause.
          expect(yield* drain([page('retired-snapshot')], 1)).toBe(slices);
        }),
    );
  });
});

function viewListingStore(adapter: Pick<CodeGraphStoreShape, 'loadActiveViewIdentities'>): CodeGraphStoreShape {
  // @ts-expect-error -- The effect under test reads only loadActiveViewIdentities from this store test double.
  return adapter;
}

function emptyMaintenanceResult() {
  return {
    cleanup: 'none',
    expiredLeases: 0,
    remaining: false,
    retiredSnapshots: 0,
    rowsDeleted: 0,
    state: 'completed',
  } as const;
}
