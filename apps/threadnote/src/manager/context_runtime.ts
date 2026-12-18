import {Effect, Ref} from 'effect';
import {codeGraphEnabled, type RuntimeConfig} from '@threadnote/workspace/config';
import {
  runCodeGraphAutomaticCompactionScheduler,
  type CodeGraphAutomaticCompactionStatus,
} from '@threadnote/graph/automatic/compaction';
import {
  observeCodeGraphLifecycleOpportunityTargets,
  runCodeGraphLifecycleOpportunity,
} from '@threadnote/graph/lifecycle/opportunity';
import {CodeGraphMaintenanceCoordinator} from '@threadnote/graph/maintenance/coordinator';
import {runContextMaintenanceScheduler} from '../memory/context/maintenance.js';

export const startManagerContextSchedulers = Effect.fn('manager.contextSchedulers')(function* (
  config: RuntimeConfig,
  status: Ref.Ref<CodeGraphAutomaticCompactionStatus>,
  onCompactionChange: Effect.Effect<void> = Effect.void,
) {
  yield* Effect.forkScoped(runContextMaintenanceScheduler(config));
  if (!codeGraphEnabled(config)) return;
  yield* Effect.forkScoped(
    runCodeGraphAutomaticCompactionScheduler(config.agentContextHome, next =>
      Ref.set(status, next).pipe(Effect.andThen(onCompactionChange)),
    ),
  );
});

/** One maintenance unit for the graphs of this home at Manager start, while the code graph is on. */
export const runManagerGraphStartupMaintenance = Effect.fn('manager.graphStartupMaintenance')(function* (
  config: RuntimeConfig,
) {
  if (!codeGraphEnabled(config)) return;
  const maintenance = yield* CodeGraphMaintenanceCoordinator;
  const targets = yield* observeCodeGraphLifecycleOpportunityTargets(config.agentContextHome);
  yield* runCodeGraphLifecycleOpportunity({
    maintenance,
    opportunity: 'startup',
    targets,
    threadnoteHome: config.agentContextHome,
  }).pipe(Effect.catch(() => Effect.void));
});
