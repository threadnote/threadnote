import {Array as EffectArray} from 'effect';
import {Clock, Console, Effect, FileSystem, Path} from 'effect';
import {agentAdapterStatus, runAgentAdapterAction} from '../agent_integration/adapter_actions.js';
import type {AgentAdapter, AgentAdapterStatus} from '../agent_integration/adapters/contract.js';
import {
  agentIntegrationRegistryPath,
  isAgentSetupCompletion,
  readAgentIntegrationRegistry,
  type AgentSurfaceReceipt,
} from '../agent_integration/registry.js';
import {runCodeGraphIndex} from '../code_graph/commands.js';
import {runCodeGraphScopeSet} from '../effect/graph_scope_cli.js';
import {worktreeBuildRequestState} from '@threadnote/graph/inventory';
import {resolveRepositoryIdentity} from '@threadnote/graph/repository';
import {compileSetupSourceVerificationBrief} from '../context_brief/index.js';
import {retrieveContextBriefGraphEvidence} from '@threadnote/context/graph/evidence';
import {planContextBrief} from '@threadnote/context/planner';
import {USER_MANIFEST_NAME} from '../constants.js';
import {CONTEXT_BRIEF_MAXIMUM_ESTIMATED_TOKENS, type ContextBriefRequestV1} from '@threadnote/context/types';
import {sha256Hex} from '@threadnote/platform/digest';
import {errorMessage} from '@threadnote/platform/errors';
import {SystemInfo} from '@threadnote/platform/system';
import {hasCurrentHooks, hasManagedHooks, hookFilePath, hooksAreOff, turnOnCommand} from '../hook_defaults.js';
import {runHooksInstall} from '../hooks.js';
import {collectDoctorChecks, runInstall} from '../lifecycle.js';
import {readSeedManifest} from '@threadnote/workspace/manifest';
import {refreshRecallDerivedIndexesFromSelection} from '@threadnote/recall/mcp/refresh';
import {runInitManifest, runSeed} from '../seeding.js';
import type {DoctorCheck} from '../types.js';
import {codeGraphEnabled, type RuntimeConfig} from '@threadnote/workspace/config';
import {expandPath} from '@threadnote/platform/paths';
import {isFile, readFileIfExists, resolveRepoName} from '../utils.js';
import {
  SETUP_MAX_DURATION_MILLISECONDS,
  SetupOperationError,
  type SetupOperationKind,
  type SetupReceiptOperationV1,
  type SetupReceiptVerificationV1,
  type SetupGraphSelectionV1,
} from './contract.js';
import type {SetupOperationOutcome, SetupOrchestratorDependencies} from './index.js';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

type EffectEnvironment<Value> =
  Value extends Effect.Effect<unknown, unknown, infer Requirements> ? Requirements : never;
type ProductionSetupServices =
  | EffectEnvironment<ReturnType<typeof verifyContextBrief>>
  | EffectEnvironment<ReturnType<typeof verifyDoctor>>
  | EffectEnvironment<ReturnType<typeof ensureCore>>
  | EffectEnvironment<ReturnType<typeof ensureHooks>>
  | EffectEnvironment<ReturnType<typeof ensureManifest>>
  | EffectEnvironment<ReturnType<typeof ensureSurface>>
  | EffectEnvironment<ReturnType<typeof indexGraph>>
  | EffectEnvironment<ReturnType<typeof inspectReversible>>
  | EffectEnvironment<ReturnType<typeof removeHooks>>
  | EffectEnvironment<ReturnType<typeof removeSurface>>
  | EffectEnvironment<ReturnType<typeof seedSetupProject>>;

export const productionSetupDependencies: SetupOrchestratorDependencies<ProductionSetupServices> = {
  workflowSetup: true,
  contextBrief: (config, projectRoot, task, graph) => verifyContextBrief(config, projectRoot, task, graph),
  doctor: config => verifyDoctor(config),
  ensureCore: (config, apply) => ensureCore(config, apply),
  ensureHooks: (config, adapter, apply) => ensureHooks(config, adapter, apply),
  ensureManifest: (config, projectRoot, apply, graph) => ensureManifest(config, projectRoot, apply, graph),
  ensureSurface: (config, adapter, projectRoot, apply, scope) =>
    ensureSurface(config, adapter, projectRoot, apply, scope),
  indexGraph: (config, projectRoot, apply, graph) => indexGraph(config, projectRoot, apply, graph),
  inspectReversible: (config, adapter, projectRoot, kind, scope) =>
    inspectReversible(config, adapter, projectRoot, kind, scope),
  removeHooks: (config, adapter, operation) => removeHooks(config, adapter, operation),
  removeSurface: (config, adapter, projectRoot, scope) => removeSurface(config, adapter, projectRoot, scope),
  seedProject: (config, projectRoot, apply) => seedSetupProject(config, projectRoot, apply),
};

/** The dependencies of `setup --dev-skills`: the workflow skills need the tools of the core toolset. */
export const workflowSetupDependencies: SetupOrchestratorDependencies<ProductionSetupServices> = {
  ...productionSetupDependencies,
  ensureSurface: (config, adapter, projectRoot, apply, scope) =>
    ensureSurface(config, adapter, projectRoot, apply, scope, true),
  selectWorkflowToolset: Effect.fn('setup.selectWorkflowToolset')(function* (config, adapter, projectRoot, scope) {
    if (yield* recordsCodingToolset(config, adapter))
      yield* ensureSurface(config, adapter, projectRoot, true, scope, true);
  }),
};

export const resolveSetupRuntimeConfig = Effect.fn('setup.resolveRuntimeConfig')(function* (config: RuntimeConfig) {
  if (config.manifestSource !== 'bundled-example') return config;
  const path = yield* Path.Path;
  return {
    ...config,
    manifestPath: path.join(config.agentContextHome, USER_MANIFEST_NAME),
    manifestSource: 'user' as const,
  };
});

const inspectReversible = Effect.fn('setup.inspectReversible')(function* (
  config: RuntimeConfig,
  adapter: AgentAdapter,
  projectRoot: string,
  kind: SetupOperationKind,
  scope?: 'user' | 'project' | 'local',
) {
  if (kind === 'manifest.ensure') {
    const beforeHash = yield* fileHash(config.manifestPath);
    return operationOutcome(
      beforeHash === undefined ? 'setup-created' : 'preexisting',
      beforeHash,
      undefined,
      config.manifestPath,
    );
  }
  if (kind === 'surface.ensure') {
    const registry = yield* readAgentIntegrationRegistry(config);
    const effectiveScope = scope ?? adapter.json?.defaultScope ?? 'user';
    if (!agentSurfaceTargetMatches(registry?.surfaces?.[adapter.catalog.id], effectiveScope, projectRoot))
      return yield* SetupOperationError.make({
        message: `${adapter.catalog.displayName} targets another scope or repository.`,
      });
    const status = yield* agentAdapterStatus(config, adapter);
    const registryPath = yield* agentIntegrationRegistryPath(config);
    return {
      beforeHash: yield* fileHash(registryPath),
      ownership: status.state === 'absent' ? 'setup-created' : 'preexisting',
      status: status.state === 'current' || status.notChecked === true ? 'already-current' : 'applied',
      subsystemReceiptRef: registryPath,
    } satisfies SetupOperationOutcome;
  }
  if (kind === 'surface.hooks' && adapter.hooks?.kind === 'legacy-client') {
    const registry = adapter.hooks.client === 'omp' ? yield* readAgentIntegrationRegistry(config) : undefined;
    const hostRoot = registry?.hosts.omp?.mcp.hostRoot;
    const hookPath = yield* setupHookPath(adapter.hooks.client, hostRoot);
    // An unreadable opt-out counts as off; `ensureHooks` warns about it.
    const [off, current, present] = yield* Effect.all([
      hooksAreOff(adapter.hooks.client).pipe(Effect.orElseSucceed(() => true)),
      hasCurrentHooks(config, adapter.hooks.client, hostRoot),
      hasManagedHooks(adapter.hooks.client, hostRoot),
    ]);
    return {
      beforeHash: yield* fileHash(hookPath),
      ownership: present || off ? 'preexisting' : 'setup-created',
      status: current || off ? 'already-current' : 'applied',
      subsystemReceiptRef: hookPath,
    } satisfies SetupOperationOutcome;
  }
  return yield* SetupOperationError.make({message: `Setup operation ${kind} has no reversible inspection.`});
});

const ensureCore = Effect.fn('setup.ensureCore')(function* (config: RuntimeConfig, apply: boolean) {
  const path = yield* Path.Path;
  const receiptPath = path.join(config.agentContextHome, 'layout.json');
  const beforeHash = yield* fileHash(receiptPath);
  yield* runInstall(config, {
    dryRun: !apply,
    printCompletion: false,
    skipReleaseLifecycle: true,
    start: false,
  });
  const afterHash = apply ? yield* fileHash(receiptPath) : undefined;
  return operationOutcome(
    beforeHash === undefined ? 'setup-created' : 'preexisting',
    beforeHash,
    afterHash,
    receiptPath,
  );
});

const ensureManifest = Effect.fn('setup.ensureManifest')(function* (
  config: RuntimeConfig,
  projectRoot: string,
  apply: boolean,
  graph?: SetupGraphSelectionV1,
) {
  const beforeHash = yield* fileHash(config.manifestPath);
  yield* runInitManifest(config, {
    dryRun: !apply,
    path: config.manifestPath,
    repo: [projectRoot],
    setupLockHeld: apply,
  });
  // The scope is part of the manifest, so the manifest step owns it and its hash covers it.
  if (graph?.roots !== undefined) {
    if (!apply)
      yield* Console.log(
        `Would save graph scope ${graph.project} (roots: ${EffectArray.join(graph.roots, ', ')}) ` +
          'and build its code graph instead of the full repository.',
      );
    else
      yield* runCodeGraphScopeSet(config, {
        closure: 'dependencies',
        include: [],
        json: false,
        path: projectRoot,
        project: graph.project,
        roots: graph.roots,
      });
  }
  const afterHash = apply ? yield* fileHash(config.manifestPath) : undefined;
  return operationOutcome(
    beforeHash === undefined ? 'setup-created' : 'preexisting',
    beforeHash,
    afterHash,
    config.manifestPath,
  );
});

export const seedSetupProject = Effect.fn('setup.seedProject')(function* (
  config: RuntimeConfig,
  projectRoot: string,
  apply: boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(config.manifestPath))) {
    yield* Console.log('Would seed curated project context after creating the manifest.');
    return {ownership: 'setup-created', status: 'applied'} satisfies SetupOperationOutcome;
  }
  const manifest = yield* readSeedManifest(config.manifestPath);
  const resolvedProjectRoot = path.resolve(yield* expandPath(projectRoot));
  let project: (typeof manifest.projects)[number] | undefined;
  for (const candidate of manifest.projects) {
    if (path.resolve(yield* expandPath(candidate.path)) !== resolvedProjectRoot) continue;
    project = candidate;
    break;
  }
  if (!project && !apply) {
    yield* Console.log('Would seed curated project context after merging the repository into the manifest.');
    return {ownership: 'preexisting', status: 'applied'} satisfies SetupOperationOutcome;
  }
  if (!project)
    return yield* SetupOperationError.make({message: 'The setup project is absent from the seed manifest.'});
  yield* runSeed(config, {dryRun: !apply, only: [project.name]});
  if (apply) yield* refreshRecallDerivedIndexesFromSelection(config, []);
  return {ownership: 'preexisting', status: 'applied'} satisfies SetupOperationOutcome;
});

const recordsCodingToolset = (config: RuntimeConfig, adapter: AgentAdapter) =>
  Effect.map(readAgentIntegrationRegistry(config), registry => {
    const receipt = adapter.legacyClient
      ? registry?.hosts[adapter.legacyClient]
      : registry?.surfaces?.[adapter.catalog.id];
    return receipt?.mcp.toolset === 'coding';
  });

export const ensureSurface = Effect.fn('setup.ensureSurface')(function* (
  config: RuntimeConfig,
  adapter: AgentAdapter,
  projectRoot: string,
  apply: boolean,
  scope?: 'user' | 'project' | 'local',
  devSkills = false,
) {
  const before = yield* agentAdapterStatus(config, adapter);
  const registryPath = yield* agentIntegrationRegistryPath(config);
  const beforeHash = yield* fileHash(registryPath);
  const effectiveScope = scope ?? adapter.json?.defaultScope ?? 'user';
  if (adapter.kind === 'json') {
    const registry = yield* readAgentIntegrationRegistry(config);
    const recorded = registry?.surfaces?.[adapter.catalog.id];
    if (!agentSurfaceTargetMatches(recorded, effectiveScope, projectRoot))
      return yield* SetupOperationError.make({
        message: `${adapter.catalog.displayName} is already installed for another scope or repository; remove it before changing targets.`,
      });
  }
  const planned = setupSurfaceAction(before);
  if (planned === 'unsupported')
    return yield* SetupOperationError.make({message: `${adapter.catalog.displayName}: ${before.detail}`});
  // Reuse and repair keep the recorded toolset. The workflow skills need the tools of core, so an install selects it.
  const action = devSkills && (yield* recordsCodingToolset(config, adapter)) ? 'install' : planned;
  if (action === 'reuse') {
    yield* Console.log(`${adapter.catalog.displayName} surface is already current.`);
    return {
      beforeHash,
      afterHash: beforeHash,
      ownership: 'preexisting',
      status: 'already-current',
      subsystemReceiptRef: registryPath,
      supportedAgentReuse: true,
    } satisfies SetupOperationOutcome;
  }
  const result = yield* runAgentAdapterAction(config, adapter, action, apply, scope, projectRoot, apply, {
    devSkills,
  });
  if (!apply)
    return {
      beforeHash,
      ownership: before.state === 'absent' ? 'setup-created' : 'preexisting',
      status: 'applied',
      subsystemReceiptRef: registryPath,
    } satisfies SetupOperationOutcome;
  const after = yield* agentAdapterStatus(config, adapter);
  // The doctor step names an entry that was not checked.
  if (after.state !== 'current' && after.notChecked !== true)
    return yield* SetupOperationError.make({message: `${adapter.catalog.displayName} did not become current.`});
  return {
    beforeHash,
    afterHash: yield* fileHash(registryPath),
    ownership: before.state === 'absent' ? 'setup-created' : 'preexisting',
    status: 'applied',
    subsystemReceiptRef: registryPath,
    supportedAgentReuse: isAgentSetupCompletion(result) && result.supportedAgentReuse,
  } satisfies SetupOperationOutcome;
});

const removeSurface = Effect.fn('setup.removeSurface')(function* (
  config: RuntimeConfig,
  adapter: AgentAdapter,
  projectRoot: string,
  scope?: 'user' | 'project' | 'local',
) {
  if (adapter.kind !== 'json')
    return yield* SetupOperationError.make({message: 'Only receipt-managed JSON surfaces support setup rollback.'});
  const effectiveScope = scope ?? adapter.json?.defaultScope ?? 'user';
  const registry = yield* readAgentIntegrationRegistry(config);
  const recorded = registry?.surfaces?.[adapter.catalog.id];
  if (!agentSurfaceTargetMatches(recorded, effectiveScope, projectRoot))
    return yield* SetupOperationError.make({
      message: `${adapter.catalog.displayName} now targets another scope or repository; refusing automatic rollback.`,
    });
  const before = yield* agentAdapterStatus(config, adapter);
  if (before.state === 'absent')
    return {ownership: 'setup-created', status: 'already-current'} satisfies SetupOperationOutcome;
  if (before.state !== 'current')
    return yield* SetupOperationError.make({
      message: `${adapter.catalog.displayName} changed after setup; refusing automatic rollback.`,
    });
  yield* runAgentAdapterAction(config, adapter, 'remove', true, scope, projectRoot, true);
  const after = yield* agentAdapterStatus(config, adapter);
  if (after.state !== 'absent')
    return yield* SetupOperationError.make({message: `${adapter.catalog.displayName} rollback did not complete.`});
  return {ownership: 'setup-created', status: 'applied'} satisfies SetupOperationOutcome;
});

const ensureHooks = Effect.fn('setup.ensureHooks')(function* (
  config: RuntimeConfig,
  adapter: AgentAdapter,
  apply: boolean,
) {
  if (adapter.hooks?.kind !== 'legacy-client')
    return yield* SetupOperationError.make({message: 'Managed hooks require an adapter hook strategy.'});
  const registry = adapter.hooks.client === 'omp' ? yield* readAgentIntegrationRegistry(config) : undefined;
  const hostRoot = registry?.hosts.omp?.mcp.hostRoot;
  const hookPath = yield* setupHookPath(adapter.hooks.client, hostRoot);
  const off = yield* hooksAreOff(adapter.hooks.client).pipe(
    Effect.catch(error => Console.warn(`WARN ${errorMessage(error)}`).pipe(Effect.as(true))),
  );
  if (off) {
    yield* Console.log(
      `${adapter.catalog.displayName} hooks are off, so setup does not change them. ` +
        `To turn them on: ${turnOnCommand(adapter.hooks.client)}`,
    );
    // `setup --undo` needs the hash to accept a file that setup left as it was.
    return {
      afterHash: yield* fileHash(hookPath),
      ownership: 'preexisting',
      status: 'already-current',
      subsystemReceiptRef: hookPath,
    } satisfies SetupOperationOutcome;
  }
  const beforeManaged = yield* hasManagedHooks(adapter.hooks.client, hostRoot);
  const beforeCurrent = yield* hasCurrentHooks(config, adapter.hooks.client, hostRoot);
  const beforeHash = yield* fileHash(hookPath);
  if (beforeCurrent) {
    yield* Console.log(`${adapter.catalog.displayName} hooks are already current.`);
    return {
      afterHash: beforeHash,
      beforeHash,
      ownership: 'preexisting',
      status: 'already-current',
      subsystemReceiptRef: hookPath,
    } satisfies SetupOperationOutcome;
  }
  yield* runHooksInstall(config, adapter.hooks.client, {
    apply,
    dryRun: !apply,
    hostRoot,
    setupLockHeld: apply,
  });
  if (apply && !(yield* hasCurrentHooks(config, adapter.hooks.client, hostRoot)))
    return yield* SetupOperationError.make({message: `${adapter.catalog.displayName} hooks did not become current.`});
  return {
    ...(apply ? {afterHash: yield* fileHash(hookPath)} : {}),
    ...(beforeHash === undefined ? {} : {beforeHash}),
    ownership: beforeManaged ? 'preexisting' : 'setup-created',
    status: 'applied',
    subsystemReceiptRef: hookPath,
  } satisfies SetupOperationOutcome;
});

const removeHooks = Effect.fn('setup.removeHooks')(function* (
  config: RuntimeConfig,
  adapter: AgentAdapter,
  operation: SetupReceiptOperationV1,
) {
  if (adapter.hooks?.kind !== 'legacy-client')
    return yield* SetupOperationError.make({message: 'Setup receipt references an unavailable hook strategy.'});
  if (
    operation.ownershipEvidence !== 'successful-mutation' ||
    operation.subsystemReceiptRef === undefined ||
    operation.afterHash === undefined
  )
    return yield* SetupOperationError.make({message: 'Hook rollback lacks exact setup ownership evidence.'});
  const path = yield* Path.Path;
  const recordedPath = operation.subsystemReceiptRef;
  const hostRoot = adapter.hooks.client === 'omp' ? path.dirname(path.dirname(path.dirname(recordedPath))) : undefined;
  if ((yield* setupHookPath(adapter.hooks.client, hostRoot)) !== recordedPath)
    return yield* SetupOperationError.make({message: 'Hook rollback target does not match its setup receipt.'});
  const currentHash = yield* fileHash(recordedPath);
  if (currentHash === undefined)
    return {ownership: 'setup-created', status: 'already-current'} satisfies SetupOperationOutcome;
  if (currentHash !== operation.afterHash)
    return yield* SetupOperationError.make({
      message: `${adapter.catalog.displayName} hooks changed after setup; refusing automatic rollback.`,
    });
  const present = yield* hasManagedHooks(adapter.hooks.client, hostRoot);
  if (!present) return {ownership: 'setup-created', status: 'already-current'} satisfies SetupOperationOutcome;
  if (!(yield* hasCurrentHooks(config, adapter.hooks.client, hostRoot)))
    return yield* SetupOperationError.make({
      message: `${adapter.catalog.displayName} hooks changed after setup; refusing automatic rollback.`,
    });
  yield* runHooksInstall(config, adapter.hooks.client, {
    apply: true,
    dryRun: false,
    hostRoot,
    remove: true,
    setupLockHeld: true,
  });
  if (yield* hasManagedHooks(adapter.hooks.client, hostRoot))
    return yield* SetupOperationError.make({message: `${adapter.catalog.displayName} hook rollback did not complete.`});
  return {ownership: 'setup-created', status: 'applied'} satisfies SetupOperationOutcome;
});

const setupHookPath = Effect.fn('setup.hookPath')(function* (
  client: NonNullable<AgentAdapter['hooks']>['client'],
  hostRoot?: string,
) {
  if (client === 'copilot')
    return yield* SetupOperationError.make({message: `${client} has no managed setup hook path.`});
  return yield* hookFilePath(client, hostRoot);
});

const indexGraph = Effect.fn('setup.indexGraph')(function* (
  config: RuntimeConfig,
  projectRoot: string,
  apply: boolean,
  graph?: SetupGraphSelectionV1,
) {
  if (!apply) {
    yield* Console.log(
      graph === undefined
        ? `Would build a current code graph for ${projectRoot}: the full repository. ` +
            'To index only one part of a large repository, pass --graph-root <path>.'
        : `Would build the code graph of project ${graph.project}.`,
    );
    return {ownership: 'preexisting', status: 'applied'} satisfies SetupOperationOutcome;
  }
  // Small repositories stay structural-only; a large one shows the vector cost and asks, or skips without a person.
  yield* runCodeGraphIndex(config, {
    cwd: projectRoot,
    structuralBelowVectorThreshold: true,
    ...(graph === undefined ? {} : {project: graph.project}),
  });
  return {ownership: 'preexisting', status: 'applied'} satisfies SetupOperationOutcome;
});

const verifyDoctor = Effect.fn('setup.verifyDoctor')(function* (config: RuntimeConfig) {
  const system = yield* SystemInfo;
  const checks = yield* collectDoctorChecks(config, {}, system.platform);
  yield* printDoctorChecks(checks);
  if (EffectArray.some(checks, check => check.status === 'fail'))
    return yield* SetupOperationError.make({message: 'Threadnote doctor reported a failed check.'});
  return {ownership: 'preexisting', status: 'verified'} satisfies SetupOperationOutcome;
});

interface SetupSourceEvidenceBrief {
  readonly coverage: {
    readonly gaps: readonly string[];
    readonly graph: {readonly complete: boolean};
    readonly omissions: {readonly graphCards: number; readonly graphContracts: number};
  };
  readonly graph: {
    readonly cards: readonly {
      readonly ref?: string;
      readonly symbol?: {
        readonly kind?: string;
        readonly line?: number;
        readonly path?: string;
        readonly qualifiedName?: string;
      };
    }[];
    readonly contracts: readonly unknown[];
  };
  readonly output?: {readonly truncated: boolean};
  readonly scope: {
    readonly freshness: string;
    readonly readyRepositories: number;
    readonly requestedRepositories: number;
  };
}

interface SetupSourceVerificationBrief {
  readonly structuredContent: SetupSourceEvidenceBrief;
  readonly text: string;
}

interface SetupGraphLocatorEvidence {
  readonly cards: readonly {readonly ref: string}[];
}

export interface SetupSourceVerificationDependencies<Requirements = never> {
  /** Repository-relative guidance file (README.md, AGENTS.md or CLAUDE.md) that anchors the orientation brief. */
  readonly guidanceAnchor?: (projectRoot: string) => Effect.Effect<string | undefined, unknown, Requirements>;
  readonly compileFinal: (
    request: ContextBriefRequestV1,
  ) => Effect.Effect<SetupSourceVerificationBrief, unknown, Requirements>;
  readonly graphLocator: (
    request: ContextBriefRequestV1,
  ) => Effect.Effect<SetupGraphLocatorEvidence, unknown, Requirements>;
  readonly resolveProject: (projectRoot: string) => Effect.Effect<string | undefined, unknown, Requirements>;
  readonly sourceHash: (projectRoot: string) => Effect.Effect<string, unknown, Requirements>;
}

const verifiedSetupBrief = Effect.fn('setup.verifiedBrief')(function* (
  brief: SetupSourceEvidenceBrief,
  startedAt: number,
  repositorySourceHash: string,
  finalOutput: string,
) {
  const elapsed = Math.round((yield* Clock.currentTimeMillis) - startedAt);
  const verification: SetupReceiptVerificationV1 = {
    contextBriefHash: yield* sha256Hex(JSON.stringify(brief)),
    durationMilliseconds: Math.min(SETUP_MAX_DURATION_MILLISECONDS, Math.max(0, elapsed)),
    freshness: 'fresh',
    graphCards: brief.graph.cards.length,
    graphContracts: brief.graph.contracts.length,
    readyRepositories: 1,
    repositorySourceHash,
    requestedRepositories: 1,
    sourceVerified: true,
  };
  return {finalOutput, ownership: 'preexisting', status: 'verified', verification} satisfies SetupOperationOutcome;
});

export const verifySetupSourceVerificationWith = Effect.fn('setup.verifySourceVerificationWith')(function* <
  Requirements = never,
>(dependencies: SetupSourceVerificationDependencies<Requirements>, projectRoot: string, task: string) {
  const startedAt = yield* Clock.currentTimeMillis;
  const sourceHashBefore = yield* dependencies.sourceHash(projectRoot);
  const project = yield* dependencies.resolveProject(projectRoot);
  if (project === undefined) {
    return yield* SetupOperationError.make({
      message: 'Final Context Brief did not contain stable, fresh, complete source evidence for the setup repository.',
    });
  }
  const compileAt = (anchor: string) =>
    dependencies.compileFinal(setupContextBriefRequest(projectRoot, task, project, anchor));
  // The verification task is an orientation task, so the repository guidance file is its best anchor. The first
  // graph card anchors a repository without one, or one whose guidance file is not graph evidence.
  const guidance =
    dependencies.guidanceAnchor === undefined ? undefined : yield* dependencies.guidanceAnchor(projectRoot);
  let compiled = guidance === undefined ? undefined : yield* compileAt(guidance);
  if (compiled === undefined || !setupBriefIsSourceVerified(compiled.structuredContent)) {
    const anchor = setupContextBriefAnchor(
      yield* dependencies.graphLocator(setupContextBriefRequest(projectRoot, task, project)),
    );
    if (anchor === undefined) {
      return yield* SetupOperationError.make({
        message:
          'Final Context Brief did not contain stable, fresh, complete source evidence for the setup repository.',
      });
    }
    compiled = yield* compileAt(anchor);
  }
  const sourceHashAfter = yield* dependencies.sourceHash(projectRoot);
  const brief = compiled.structuredContent;
  if (!setupBriefIsSourceVerified(brief) || sourceHashBefore !== sourceHashAfter) {
    return yield* SetupOperationError.make({
      message: 'Final Context Brief did not contain stable, fresh, complete source evidence for the setup repository.',
    });
  }
  return yield* verifiedSetupBrief(brief, startedAt, sourceHashAfter, setupContextBriefSummary(brief));
});

/** With the code graph off, the brief must resolve the checkout from Git while its source stays unchanged. */
const verifySetupGitBrief = Effect.fn('setup.verifyGitBrief')(function* (
  config: RuntimeConfig,
  projectRoot: string,
  task: string,
) {
  const startedAt = yield* Clock.currentTimeMillis;
  const sourceHash = yield* setupRepositorySourceHash(projectRoot);
  const brief = (yield* compileSetupSourceVerificationBrief(config, setupContextBriefRequest(projectRoot, task)))
    .structuredContent;
  if (
    brief.scope.freshness !== 'fresh' ||
    brief.scope.readyRepositories !== 1 ||
    sourceHash !== (yield* setupRepositorySourceHash(projectRoot))
  )
    return yield* SetupOperationError.make({
      message: 'The final Context Brief did not resolve the setup repository from Git.',
    });
  return yield* verifiedSetupBrief(
    brief,
    startedAt,
    sourceHash,
    'Context Brief verified: the Git state of the repository is available.',
  );
});

const verifyContextBrief = Effect.fn('setup.verifyContextBrief')(function* (
  config: RuntimeConfig,
  projectRoot: string,
  task: string,
  graph?: SetupGraphSelectionV1,
) {
  if (!codeGraphEnabled(config)) return yield* verifySetupGitBrief(config, projectRoot, task);
  return yield* verifySetupSourceVerificationWith(
    {
      compileFinal: request => compileSetupSourceVerificationBrief(config, request),
      graphLocator: request => retrieveContextBriefGraphEvidence(config, planContextBrief(request).graph),
      guidanceAnchor: setupGuidanceAnchor,
      // A named graph project selects the scoped graph that setup built; the brief only verifies source evidence.
      resolveProject: root => (graph === undefined ? resolveRepoName(root) : Effect.succeed(graph.project)),
      sourceHash: setupRepositorySourceHash,
    },
    projectRoot,
    task,
  );
});

const SETUP_GUIDANCE_FILES = ['README.md', 'AGENTS.md', 'CLAUDE.md'] as const;

const setupGuidanceAnchor = Effect.fn('setup.guidanceAnchor')(function* (projectRoot: string) {
  const path = yield* Path.Path;
  for (const name of SETUP_GUIDANCE_FILES) if (yield* isFile(path.join(projectRoot, name))) return name;
  return undefined;
});

/** Short human summary of the structured setup brief: the verified counts and the top graph evidence. */
export function setupContextBriefSummary(brief: SetupSourceEvidenceBrief): string {
  const cards = brief.graph.cards.length;
  const header = `Context Brief verified: ${brief.scope.freshness} source, ${cards} graph ${cards === 1 ? 'card' : 'cards'}.`;
  const symbol = brief.graph.cards[0]?.symbol;
  if (symbol?.path === undefined) return header;
  const line = symbol.line === undefined ? '' : `:${symbol.line}`;
  const name = symbol.qualifiedName;
  const label = name === undefined ? '' : ` (${symbol.kind === undefined ? name : `${symbol.kind} ${name}`})`;
  return `${header}\nTop evidence: ${symbol.path}${line}${label}.`;
}

export function setupContextBriefRequest(
  projectRoot: string,
  task: string,
  project?: string,
  codeRef?: string,
): ContextBriefRequestV1 {
  return {
    budgetTokens: CONTEXT_BRIEF_MAXIMUM_ESTIMATED_TOKENS,
    ...(codeRef === undefined ? {} : {codeRefs: [codeRef]}),
    mode: codeRef === undefined ? 'brief' : 'locate',
    scope: {callerCwd: projectRoot, kind: 'repository', ...(project === undefined ? {} : {project})},
    task,
  };
}

export function setupContextBriefAnchor(graph: SetupGraphLocatorEvidence): string | undefined {
  return graph.cards[0]?.ref;
}

function operationOutcome(
  ownership: 'setup-created' | 'preexisting',
  beforeHash: string | undefined,
  afterHash: string | undefined,
  subsystemReceiptRef: string,
): SetupOperationOutcome {
  return {
    ...(afterHash === undefined ? {} : {afterHash}),
    ...(beforeHash === undefined ? {} : {beforeHash}),
    ownership,
    status: beforeHash !== undefined && beforeHash === afterHash ? 'already-current' : 'applied',
    subsystemReceiptRef,
  };
}

const fileHash = Effect.fn('setup.fileHash')(function* (target: string) {
  const content = yield* readFileIfExists(target);
  return content === undefined ? undefined : yield* sha256Hex(content);
});

const printDoctorChecks = Effect.fn('setup.printDoctorChecks')(function* (checks: readonly DoctorCheck[]) {
  for (const check of checks)
    yield* Console.log(`${Effect2.pipe(check.status, EffectString.toUpperCase)} ${check.name}: ${check.detail}`);
});

export function setupSurfaceAction(status: AgentAdapterStatus): 'install' | 'repair' | 'reuse' | 'unsupported' {
  if (status.state === 'current') return 'reuse';
  if (status.state === 'absent') return 'install';
  if (status.state === 'manual' || status.state === 'unsupported') return 'unsupported';
  return 'repair';
}

export function agentSurfaceTargetMatches(
  receipt: Pick<AgentSurfaceReceipt, 'cwd' | 'scope'> | undefined,
  scope: 'user' | 'project' | 'local',
  projectRoot: string,
): boolean {
  const requestedCwd = scope === 'user' ? undefined : projectRoot;
  return receipt === undefined || (receipt.scope === scope && receipt.cwd === requestedCwd);
}

export function setupBriefIsSourceVerified(brief: SetupSourceEvidenceBrief): boolean {
  return (
    brief.scope.freshness === 'fresh' &&
    brief.scope.requestedRepositories === 1 &&
    brief.scope.readyRepositories === 1 &&
    brief.coverage.graph.complete &&
    !brief.coverage.gaps.includes('graph-evidence-partial') &&
    !brief.coverage.gaps.includes('graph-query-warning') &&
    brief.coverage.omissions.graphCards === 0 &&
    brief.coverage.omissions.graphContracts === 0 &&
    brief.graph.cards.length + brief.graph.contracts.length > 0
  );
}

export const setupRepositorySourceHash = Effect.fn('setup.repositorySourceHash')(function* (projectRoot: string) {
  const identity = yield* resolveRepositoryIdentity(projectRoot);
  const worktree = yield* worktreeBuildRequestState(identity);
  return yield* sha256Hex(
    JSON.stringify({
      dirty: worktree.dirty,
      fingerprint: worktree.fingerprint,
      headCommit: identity.headCommit,
      repositoryId: identity.repositoryId,
      worktreeId: identity.worktreeId,
    }),
  );
});
