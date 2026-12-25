import {
  completeRecallEmbeddingDemand,
  readRecallEmbeddingDemand,
  recallEmbeddingModelIdentity,
  requestRecallEmbeddings,
  recallEmbeddingObservedState,
} from '@threadnote/recall/background/demand';
import {
  completeRecallLexicalRefresh,
  RECALL_LEXICAL_DEMAND_DIRECTORY,
  readRecallLexicalScope,
  requestRecallLexicalRefresh,
} from '@threadnote/recall/background/lexical-demand';
import {recallEmbeddingWorkerControlState} from './recall/embedding_worker_process.js';
import {shareSyncDoctorChecks} from './share/sync_notices.js';
import {Array as EffectArray} from 'effect';
import {queueAutomaticModelSetup} from './models/setup_lifecycle.js';
import {stopModelSetup} from './models/setup.js';
import {Cause, Clock, Console, Effect, FileSystem, Option, Path, Result, Schema} from 'effect';
import {
  repairRegisteredAgentAdapters,
  removeRegisteredAgentAdaptersInTransaction,
} from './agent_integration/adapter_actions.js';
import {agentAdapterDoctorChecks} from './agent_integration/adapter_actions.js';
import {getAgentAdapter} from './agent_integration/adapters.js';
import {agentSurfaceFileProblem} from './agent_integration/surfaces.js';
import {
  migrateLegacyAgentIntegrations,
  readAgentIntegrationRegistry,
  registeredAgentClients,
  repairableAgentClients,
  removeAgentIntegrationsInTransaction,
  repairAgentIntegrations,
} from './agent_integration/index.js';
import {type AgentIntegrationRegistry, withAgentIntegrationLock} from './agent_integration/registry.js';
import {startProgress, withProgressLine} from './cli_ui.js';
import {commandShimCheck, hasStandaloneExecutable, installCommandShim, removeCommandShim} from './command-shim.js';
import {CONNECT_AGENT_STEP} from './constants.js';
import {printUninstallSummary} from './uninstall_summary.js';
import {sha256FileHex} from '@threadnote/platform/digest';
import {applyHookDefaults, hooksDoctorCheck, removeManagedHooks} from './hook_defaults.js';
import {reconcileClaudePluginManifests, removeClaudePluginManifests} from './share/artifact/claude_plugin.js';
import {keptDevSkillsText, removeOwnedDevSkills, withDevSkillsRemovalLease} from './dev_skills/index.js';
import {doctorCommand, failForMovedHome, isMovedHome, movedHomeProblem, readHomeIndex} from './dev_skills/registry.js';
import type {DevSkillsMutationLease} from './dev_skills/index.js';
import {withSetupMutationLock} from './setup/lock.js';
import {otherUserNotesCheck, warnOtherUserNotes} from './other_user_notes.js';
import {localAiDoctorCheck} from './effect/local-ai.js';
import {hasLocalMemoryNotes} from '@threadnote/memory/local-path';
import {SystemInfo} from '@threadnote/platform/system';
import {ensureHomeManifest} from './home_manifest.js';
import {ensurePrivateHome, privateHomeDirectories, reportPrivateHome} from './home_privacy.js';
import {loadNativeVectorReader} from '@threadnote/recall/vector/native-reader-payload';
import {fromPromise} from '@threadnote/platform/errors';
import {
  activeInstalledRelease,
  activeInstalledVersion,
  activateStandaloneRelease,
  pruneStandaloneReleases,
  withStandaloneInstallationLock,
} from './installations.js';
import {
  inferConfiguredMcpClients,
  isPersonalThreadnoteHome,
  mcpConfigFileProblem,
  mcpConfigurationChecks,
  removeMcpConfigs,
  removeMcpSnippets,
  resolveMcpClients,
  runMcpInstall,
} from './mcp/index.js';
import {reconcileActivatedCodexMcp} from './mcp/codex_broker_activation.js';
import {legacyProcessDoctorCheck} from './process/diagnostics.js';
import {prepareReleaseDevSkills, refreshReleaseDevSkills} from './release/dev_skills_update.js';
import {maybeRunPostUpdateAfterRepair, recordCompletedSetup, showCodeGraphOffNotice} from './release/index.js';
import {imageProjectionDoctorCheck} from './image_projection/config.js';
import {
  TELEMETRY_CONSENT_VERSION,
  readTelemetryConfiguration,
  readTelemetryConsentRenewal,
  telemetryEnvironmentOptOut,
} from './telemetry/config.js';
import {
  currentRecallCorpusGeneration,
  loadRecallIndexData,
  RecallIndexSourceChanged,
  recallIndexStatus,
  type RecallIndexProgress,
  type RecallIndexStatus,
} from '@threadnote/recall/index';
import {readSeedManifest, uriSegment} from '@threadnote/workspace/manifest';
import {lexicalRefreshDisposition} from '@threadnote/recall/mcp/refresh';
import {memoryFileDoctorChecks} from './memory/file_doctor.js';
import {deferredCodeAnchorDoctorCheck} from './memory/deferred/code_anchor.js';
import {handoffSaveDoctorCheck} from './memory/handoff_save_operation.js';
import {migrateThreadnoteStorageLayout} from './migration/layout.js';
import {applyLegacyInstallationCleanup, planLegacyInstallationCleanup} from './migration/legacy-installations.js';
import {stopVerifiedLegacyLocalAi} from './migration/legacy-runtime.js';
import {migrateLegacyLocalModels} from './migration/models.js';
import {hasUnmigratedWorkflowRecords} from './migration/workflow_records.js';
import {provisionCoreEmbedding} from './models/core-embedding.js';
import {LocalModelCatalog, type LocalModelManifest} from '@threadnote/inference/models/catalog';
import {readModelSelection, selectedEmbeddingModelId} from '@threadnote/inference/models/selection';
import {LocalModelStore} from '@threadnote/inference/models/store';
import {
  loadRecallVectorAuthorizationKey,
  readLastRecallVectorRefresh,
  rebuildVectorIndex,
  VectorCorpusGenerationChanged,
  vectorIndexStatus,
  type VectorIndexProgress,
  type VectorIndexStatus,
} from '@threadnote/recall/vector-index';
import {
  readVectorIndexReport,
  type VectorIndexGenerationReadiness,
  type VectorIndexReadReport,
  vectorIndexGenerationReadiness,
} from '@threadnote/recall/vector/semantic-read';
import type {RecallVectorRefreshRecord} from '@threadnote/recall/diagnostics';
import {
  codeGraphDoctorCheck,
  type CodeGraphMaintenanceProgress,
  type CodeGraphRepairCompletion,
  repairCodeGraphIndexes,
} from '@threadnote/graph/maintenance';
import {codeGraphDataBytes} from './code_graph/commands/purge_all.js';
import {formatBytes} from './code_graph/materialization_output.js';
import {formatCodeGraphDoctorProgressLine, formatCodeGraphRepairProgressLine} from '@threadnote/graph/cli/progress';
import {
  isThreadnoteStorageLayoutReceipt,
  threadnoteStorageLayout,
  THREADNOTE_STORAGE_LAYOUT_VERSION,
} from '@threadnote/store/layout';
import type {
  AgentClient,
  DoctorCheck,
  DoctorOptions,
  ForgetOptions,
  InstallOptions,
  RepairOptions,
  StartOptions,
  UninstallOptions,
} from './types.js';
import {codeGraphEnabled, type RuntimeConfig} from '@threadnote/workspace/config';
import {readTeamsFile} from './share/core.js';
import {assertSafeThreadnoteHomeForErase, findGit, formatStatus, gitMissingMessage} from './utils.js';
import {errorMessage} from '@threadnote/platform/errors';
import {isSqlError} from 'effect/sql/SqlError';
import {anonymousTelemetryDiagnosticFromError} from './telemetry/diagnostic.js';
import {EmbeddingFailed} from '@threadnote/inference/engine/errors';
import {
  LocalModelWorkerTransportError,
  projectLocalModelWorkerExitObservation,
} from './effect/ai/isolated-local-model-runtime.js';
import {toolRoot} from '@threadnote/workspace/installation';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

class LifecycleOperationError extends Schema.TaggedError<LifecycleOperationError, {readonly brand: unique symbol}>()(
  'LifecycleOperationError',
  {
    cause: Schema.optionalKey(Schema.Defect()),
    message: Schema.String,
  },
) {}

const LAYOUT_RECEIPT = 'layout.json';
export const RECALL_INDEX_MAINTENANCE_GENERATION_RETRY_LIMIT = 4;
/** Foreground recall preparation finished, or rebuilt indexes wait for queued background catch-up. */
export type RecallPreparationOutcome = 'ready' | 'catching-up';

const formatDuration = (milliseconds: number) => {
  const seconds = Math.max(0, Math.round(milliseconds / 1000));
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
};

/** Vector rebuild progress with an ETA from the embedding rate since the first progress report. */
export function vectorProgressMessage(
  progress: VectorIndexProgress,
  first: {readonly at: number; readonly completed: number} | undefined,
  now: number,
): string {
  if (progress.phase === 'activating') return `Activating vector recall index with ${progress.chunkCount} chunk(s).`;
  const percentage = progress.total === 0 ? 100 : Math.floor((progress.completed / progress.total) * 100);
  const done = first === undefined ? 0 : progress.completed - first.completed;
  const eta =
    first !== undefined && done > 0 && now > first.at
      ? `; about ${formatDuration(((now - first.at) / done) * (progress.total - progress.completed))} left`
      : '';
  return `Embedding recall chunks: ${progress.completed}/${progress.total} (${percentage}%; ${progress.reused} reused${eta}).`;
}

// Only typed metadata crosses this error boundary; driver messages and SQL do not.
const RECALL_REPAIR_SQL_REASONS = new Set([
  'ConnectionError',
  'AuthenticationError',
  'AuthorizationError',
  'SqlSyntaxError',
  'UniqueViolation',
  'ConstraintError',
  'DeadlockError',
  'SerializationError',
  'LockTimeoutError',
  'StatementTimeoutError',
  'UnknownError',
]);
const RECALL_REPAIR_SQLITE_CODES = new Set([
  'SQLITE_ERROR',
  'SQLITE_INTERNAL',
  'SQLITE_PERM',
  'SQLITE_ABORT',
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'SQLITE_NOMEM',
  'SQLITE_READONLY',
  'SQLITE_INTERRUPT',
  'SQLITE_IOERR',
  'SQLITE_CORRUPT',
  'SQLITE_NOTFOUND',
  'SQLITE_FULL',
  'SQLITE_CANTOPEN',
  'SQLITE_PROTOCOL',
  'SQLITE_EMPTY',
  'SQLITE_SCHEMA',
  'SQLITE_TOOBIG',
  'SQLITE_CONSTRAINT',
  'SQLITE_MISMATCH',
  'SQLITE_MISUSE',
  'SQLITE_NOLFS',
  'SQLITE_AUTH',
  'SQLITE_FORMAT',
  'SQLITE_RANGE',
  'SQLITE_NOTADB',
  'SQLITE_BUSY_RECOVERY',
  'SQLITE_BUSY_SNAPSHOT',
  'SQLITE_BUSY_TIMEOUT',
  'SQLITE_LOCKED_SHAREDCACHE',
  'SQLITE_CONSTRAINT_UNIQUE',
  'SQLITE_CONSTRAINT_FOREIGNKEY',
]);

export function recallIndexRepairFailureDiagnostic(error: unknown) {
  try {
    if (isSqlError(error)) {
      const sqlReason = RECALL_REPAIR_SQL_REASONS.has(error.reason._tag) ? error.reason._tag : 'UnknownError';
      const driver = error.reason.cause;
      const code: unknown =
        typeof driver === 'object' && driver !== null
          ? Object.getOwnPropertyDescriptor(driver, 'code')?.value
          : undefined;
      return {
        errorType: 'SqlError',
        sqlReason,
        ...(typeof code === 'string' && RECALL_REPAIR_SQLITE_CODES.has(code) ? {sqliteCode: code} : {}),
      };
    }
    const diagnostic = anonymousTelemetryDiagnosticFromError(error);
    const exitObservation =
      Schema.is(EmbeddingFailed)(error) && Schema.is(LocalModelWorkerTransportError)(error.cause)
        ? projectLocalModelWorkerExitObservation(error.cause.exitObservation)
        : undefined;
    return diagnostic?.domain === 'model-worker'
      ? {
          errorType: diagnostic.errorType,
          domain: diagnostic.domain,
          operation: diagnostic.operation,
          reason: diagnostic.reason,
          ...(exitObservation === undefined ? {} : {exitObservation}),
        }
      : {errorType: diagnostic?.errorType ?? 'UnknownError'};
  } catch {
    return {errorType: 'UnknownError'};
  }
}

/** The isolated local AI worker timed out during embedding after its own retry. */
export const isLocalAiEmbeddingTimeout = (error: unknown): error is EmbeddingFailed =>
  Schema.is(EmbeddingFailed)(error) &&
  Schema.is(LocalModelWorkerTransportError)(error.cause) &&
  error.cause.reason === 'timeout';

const isConcurrentRecallCorpusChange = (error: unknown) =>
  Schema.is(VectorCorpusGenerationChanged)(error) || Schema.is(RecallIndexSourceChanged)(error);

export function recallIndexMaintenanceShouldRetry(error: unknown, completedRetries: number): boolean {
  return (
    Number.isSafeInteger(completedRetries) &&
    completedRetries >= 0 &&
    completedRetries < RECALL_INDEX_MAINTENANCE_GENERATION_RETRY_LIMIT &&
    isConcurrentRecallCorpusChange(error)
  );
}

/**
 * Other sessions kept writing memories through every bounded catch-up pass. The rebuilt indexes
 * are sound and only behind by those writes, so queue background maintenance for them instead
 * of failing. A structurally unsafe lexical index still fails.
 */
const queueRecallCatchUpAfterConcurrentWrites = Effect.fn('lifecycle.queueRecallCatchUpAfterConcurrentWrites')(
  function* (config: RuntimeConfig) {
    if (lexicalRefreshDisposition(yield* recallIndexStatus(config, false)) === 'unsafe') return false;
    yield* requestRecallLexicalRefresh({...config, includeInactive: false});
    yield* requestRecallEmbeddings(config, true);
    yield* Console.log(
      'Recall indexes were rebuilt. Other sessions are still writing memories; background maintenance indexes their changes.',
    );
    return true;
  },
  Effect.catchCauseIf(
    cause => !Cause.hasInterrupts(cause),
    () => Effect.succeed(false),
  ),
);

export const verifyRecallIndexMaintenanceReadiness = Effect.fn('lifecycle.verifyRecallIndexMaintenanceReadiness')(
  function* <VectorError, VectorRequirements, LexicalError, LexicalRequirements>(input: {
    readonly manifestId: string;
    readonly readLexicalStatus: () => Effect.Effect<RecallIndexStatus, LexicalError, LexicalRequirements>;
    readonly readVectorReadiness: () => Effect.Effect<VectorIndexGenerationReadiness, VectorError, VectorRequirements>;
    readonly requestedGeneration: string;
  }) {
    const vectorReadiness = yield* input.readVectorReadiness();
    if (vectorReadiness !== 'current') {
      return yield* LifecycleOperationError.make({
        message: `The vector recall index is ${vectorReadiness} after maintenance.`,
      });
    }
    const lexicalStatus = yield* input.readLexicalStatus();
    if (lexicalStatus.ready && lexicalStatus.generation === input.requestedGeneration) return;
    if (
      lexicalStatus.reason === 'canonical documents changed; run `threadnote repair`' ||
      (lexicalStatus.ready && lexicalStatus.generation !== input.requestedGeneration)
    ) {
      return yield* VectorCorpusGenerationChanged.make({
        message: 'The lexical recall corpus changed while vector work was in progress.',
        modelId: input.manifestId,
        requestedGeneration: input.requestedGeneration,
      });
    }
    return yield* LifecycleOperationError.make({
      message: `The lexical recall index is not ready after maintenance: ${lexicalStatus.reason ?? 'unknown state'}.`,
    });
  },
);

/**
 * Repair reuses a lexical index that is ready or behind only canonical document changes: the incremental
 * refresh re-indexes just the changed documents. A missing, policy-changed, or unsafe index is rebuilt in full.
 */
export function repairForcesLexicalRebuild(status: RecallIndexStatus): boolean {
  return !(
    lexicalRefreshDisposition(status) === 'current' ||
    status.reason === 'canonical documents changed; run `threadnote repair`'
  );
}

/** Runs one lexical pass over the canonical documents with progress and prints the prepared document count. */
export const prepareLexicalRecallIndex = Effect.fn('lifecycle.prepareLexicalRecallIndex')(function* (
  config: RuntimeConfig,
  options: {readonly forceRefresh: boolean; readonly scanSources: boolean},
) {
  yield* Console.log(
    options.forceRefresh
      ? 'Preparing lexical recall from canonical documents.'
      : 'Catching up lexical recall with changed canonical documents.',
  );
  const index = yield* Effect.acquireUseRelease(
    startProgress('Rebuilding lexical recall index from canonical documents.'),
    progress =>
      loadRecallIndexData(config, {
        forceRefresh: options.forceRefresh,
        includeInactive: false,
        scanSources: options.scanSources,
        onProgress: state => progress.update(recallProgressMessage(state)).pipe(Effect.ignore),
      }),
    progress => progress.stop,
  );
  yield* Console.log(`Lexical recall prepared: ${index.corpusStatistics.documentCount} canonical document(s).`);
  return index;
});

/** Foreground preparation shared by explicit repair and index rebuild. */
export const prepareRecallIndexes = Effect.fn('lifecycle.prepareRecallIndexes')(function* <E, R>(
  config: RuntimeConfig,
  manifest: LocalModelManifest,
  authorizationKey: string,
  verifyInputs: Effect.Effect<void, E, R>,
  options: {readonly repair?: boolean} = {},
) {
  // A build of the selected model for this configuration settles demand that existed before it,
  // including a blocked one. Completion is fenced by revision, so a write during the build stays queued.
  // Repair also settles demand with another repository list: it would bring back an index that programs with
  // this list reject. A program that still uses the other list asks again.
  const settled = Option.getOrUndefined(yield* readRecallEmbeddingDemand(config).pipe(Effect.option))?.desired;
  const covers = settled !== undefined && (options.repair === true || settled.manifestPath === config.manifestPath);
  if (options.repair) yield* dropLexicalWorkOfOtherLists(config);
  // `index rebuild` always forces one full lexical pass. Repair reuses a reusable index and catches it up
  // incrementally; an unreadable status counts as not reusable. Later passes always catch up incrementally.
  const initialLexical = options.repair ? yield* recallIndexStatus(config, false).pipe(Effect.option) : Option.none();
  let lexicalPublished = Option.exists(initialLexical, status => !repairForcesLexicalRebuild(status));
  for (let completedRetries = 0; ; completedRetries += 1) {
    const attempt = yield* Effect.gen(function* () {
      const index = yield* prepareLexicalRecallIndex(config, {
        forceRefresh: !lexicalPublished,
        // Repair always scans every source, so a reused index still picks up files edited outside Threadnote.
        scanSources: options.repair === true,
      });
      lexicalPublished = true;
      yield* verifyInputs;
      yield* Console.log(`Embedding ${index.candidates.length} canonical document(s) with ${manifest.id}.`);
      const result = yield* Effect.acquireUseRelease(
        startProgress('Embedding recall chunks.'),
        progress => {
          let first: {readonly at: number; readonly completed: number} | undefined;
          return rebuildVectorIndex(config, manifest, index.candidates, {
            authorizationKey,
            corpusGeneration: index.generation,
            currentCorpusGeneration: () => verifyInputs.pipe(Effect.andThen(currentRecallCorpusGeneration(config))),
            onProgress: state =>
              Effect.gen(function* () {
                const now = yield* Clock.currentTimeMillis;
                if (state.phase === 'embedding') first ??= {at: now, completed: state.completed};
                yield* progress.update(vectorProgressMessage(state, first, now));
              }).pipe(Effect.ignore),
          });
        },
        progress => progress.stop,
      );
      yield* verifyRecallIndexMaintenanceReadiness({
        manifestId: manifest.id,
        readLexicalStatus: () => recallIndexStatus(config, false),
        readVectorReadiness: () =>
          vectorIndexGenerationReadiness(config.agentContextHome, manifest, index.generation, authorizationKey),
        requestedGeneration: index.generation,
      });
      yield* verifyInputs;
      yield* Console.log(
        `Activated vector generation ${result.generation}: ${result.chunkCount} chunk(s), ${result.dimensions} dimensions.`,
      );
      yield* Console.log(`Lexical and vector recall indexes are ready for ${manifest.id}.`);
    }).pipe(Effect.result);
    if (Result.isSuccess(attempt)) {
      if (
        covers &&
        selectedEmbeddingModelId(yield* readModelSelection(config.agentContextHome), 'recall') === manifest.id
      )
        yield* completeRecallEmbeddingDemand(config, settled.token, settled.revision).pipe(
          Effect.catchCauseIf(
            cause => !Cause.hasInterrupts(cause),
            () => Console.error('Background recall demand could not be cleared; run `threadnote repair`.'),
          ),
        );
      return 'ready';
    }
    if (recallIndexMaintenanceShouldRetry(attempt.failure, completedRetries)) continue;
    if (
      lexicalPublished &&
      isConcurrentRecallCorpusChange(attempt.failure) &&
      (yield* queueRecallCatchUpAfterConcurrentWrites(config))
    )
      return 'catching-up';
    // Under load the isolated worker can time out after its retry. Embedded values stay stored by vector
    // key, so the next build reuses them. Background maintenance builds only the selected model.
    if (lexicalPublished && isLocalAiEmbeddingTimeout(attempt.failure)) {
      const continues =
        selectedEmbeddingModelId(yield* readModelSelection(config.agentContextHome), 'recall') === manifest.id;
      if (continues) yield* requestRecallEmbeddings(config, true);
      const message =
        'Word search is ready. Meaning search is not up to date, because the machine was too busy to finish it. ' +
        (continues
          ? 'Background maintenance continues the work and keeps the finished part.'
          : 'Run the command again later. It keeps the finished part.');
      if (options.repair !== true) return yield* LifecycleOperationError.make({cause: attempt.failure, message});
      yield* Console.log(message);
      return 'catching-up';
    }
    return yield* Effect.fail(attempt.failure);
  }
});

interface RunInstallOptions extends InstallOptions {
  readonly skipRecallIndexes?: boolean;
  readonly skipReleaseLifecycle?: boolean;
}

interface RunRepairOptions extends RepairOptions {
  readonly skipAgentIntegrations?: boolean;
  /** Caller already owns the standalone installation lock. */
  readonly skipReleaseLifecycle?: boolean;
}

interface RunDoctorOptions extends DoctorOptions {
  readonly codeGraphCheck?: DoctorCheck;
}

interface CollectDoctorOptions extends RunDoctorOptions {
  readonly onCodeGraphProgress?: (progress: CodeGraphMaintenanceProgress) => Effect.Effect<void, unknown>;
  readonly withCodeGraphProgressLine?: boolean;
}

export const runDoctor = Effect.fn('lifecycle.doctor')(function* (config: RuntimeConfig, options: RunDoctorOptions) {
  const system = yield* SystemInfo;
  yield* Console.log('Running Threadnote doctor checks.');
  const checks = yield* collectDoctorChecks(
    config,
    {
      ...options,
      withCodeGraphProgressLine: true,
    },
    system.platform,
  );
  for (const check of checks) {
    yield* Console.log(`${formatStatus(check.status)} ${check.name}: ${check.detail}`);
  }
  const failureCount = EffectArray.filter(checks, check => check.status === 'fail').length;
  const warningCount = EffectArray.filter(checks, check => check.status === 'warn').length;
  yield* Console.log(`\nSummary: ${failureCount} failure(s), ${warningCount} warning(s)`);
  if (options.strict === true && failureCount > 0) {
    yield* Effect.sync(() => system.setExitCode(1));
  }
});

export const collectDoctorChecks = Effect.fn('lifecycle.collectDoctorChecks')(function* (
  config: RuntimeConfig,
  options: CollectDoctorOptions = {},
  currentPlatform?: NodeJS.Platform,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  const platform = currentPlatform ?? system.platform;
  const layout = threadnoteStorageLayout(path, config.agentContextHome, config.account, uriSegment(config.user));
  const lexicalStatus = yield* recallIndexStatus(config, false).pipe(
    Effect.catch(cause =>
      Effect.succeed({
        documentCount: 0,
        ready: false,
        reason: errorMessage(cause),
      } satisfies RecallIndexStatus),
    ),
  );
  const lexicalCatchUp = yield* recallLexicalCatchUpState(config, lexicalStatus);
  const checks: DoctorCheck[] = [
    {detail: options.dryRun ? 'dry run; no writes' : 'read-only checks', name: 'mode', status: 'ok'},
    {
      detail: platform,
      name: 'platform',
      status: ['darwin', 'linux', 'win32'].includes(platform) ? 'ok' : 'warn',
    },
    {
      detail: `v${system.runtimeVersion}; embedded in the Threadnote executable`,
      name: 'bun runtime',
      status: 'ok',
    },
  ];
  checks.push(
    yield* safeDoctorCheck(
      'git',
      findGit().pipe(
        Effect.map(
          git => ({detail: git ?? gitMissingMessage(platform), name: 'git', status: git ? 'ok' : 'warn'}) as const,
        ),
      ),
    ),
  );
  checks.push(yield* safeDoctorCheck('threadnote shim', commandShimCheck(config.agentContextHome)));
  checks.push(yield* safeDoctorCheck('standalone process lifecycle', legacyProcessDoctorCheck(config)));
  checks.push(
    yield* safeDoctorCheck(
      'native vector reader',
      fromPromise('doctor.nativeVectorReader', () => loadNativeVectorReader(system)).pipe(
        Effect.map(() => ({
          detail: 'verified required native vector reader',
          name: 'native vector reader',
          status: 'ok' as const,
        })),
      ),
    ),
  );
  checks.push(
    yield* safeDoctorCheck(
      'Threadnote home',
      fs.exists(config.agentContextHome).pipe(
        Effect.map(exists => ({
          detail: config.agentContextHome,
          name: 'Threadnote home',
          status: exists ? ('ok' as const) : ('warn' as const),
        })),
      ),
    ),
  );
  checks.push(
    yield* safeDoctorCheck('storage layout', layoutReceiptCheck(fs, path, config.agentContextHome)),
    yield* safeDoctorCheck('seed manifest', manifestCheck(config.manifestPath)),
    yield* safeDoctorCheck('shared teams', sharedTeamsCheck(config)),
    yield* safeDoctorCheck('local generation model', localAiDoctorCheck(config)),
    yield* telemetryDoctorCheck(config),
    yield* imageProjectionDoctorCheck(config),
  );
  const inferredMcpClients = yield* inferConfiguredMcpClients(config).pipe(Effect.orElseSucceed(() => []));
  const moved = yield* movedHomeProblem(config);
  checks.push(...(yield* safeDoctorChecks('MCP configuration', mcpConfigurationChecks(config, inferredMcpClients))));
  checks.push(
    recallIndexCheck(lexicalStatus, lexicalCatchUp),
    yield* safeDoctorCheck('embedding model', embeddingModelCheck(config)),
    yield* safeDoctorCheck('vector recall index', vectorRecallIndexCheck(config, lexicalStatus, lexicalCatchUp)),
    ...(codeGraphEnabled(config)
      ? [
          yield* safeDoctorCheck(
            'native code graph',
            options.withCodeGraphProgressLine === true && options.codeGraphCheck === undefined
              ? withProgressLine(formatCodeGraphDoctorProgressLine({current: 0, phase: 'checking', total: 1}), update =>
                  codeGraphDoctorCheck(
                    config.agentContextHome,
                    progress => update(formatCodeGraphDoctorProgressLine(progress)),
                    options.codeGraphCheck,
                  ),
                )
              : codeGraphDoctorCheck(config.agentContextHome, options.onCodeGraphProgress, options.codeGraphCheck),
          ),
        ]
      : // Agents read this output without a terminal, and they get no graph wording while the graph is off.
        system.stdoutIsTTY
        ? yield* safeDoctorChecks('code graph data', codeGraphDataDoctorChecks(config))
        : []),
    ...(yield* safeDoctorChecks('memory project consistency', memoryFileDoctorChecks(config, lexicalStatus))),
    ...(yield* otherUserNotesCheck(config)),
    yield* safeDoctorCheck('deferred code anchors', deferredCodeAnchorDoctorCheck(config)),
    ...(yield* safeDoctorChecks('shared team sync', shareSyncDoctorChecks(config))),
    yield* safeDoctorCheck('handoff saves', handoffSaveDoctorCheck(config)),
    ...(yield* safeDoctorChecks('workflow records', workflowRecordsDoctorChecks(config))),
    ...(moved === undefined ? [] : [{detail: moved.message, name: 'development workflows', status: 'warn' as const}]),
  );
  checks.push(...(yield* safeDoctorChecks('agent integrations', agentAdapterDoctorChecks(config, inferredMcpClients))));
  checks.push(yield* hooksDoctorCheck(config));
  if (Effect2.pipe(config.agentContextHome, EffectString.endsWith('.openviking'))) {
    checks.push({
      detail: 'THREADNOTE_HOME still targets a legacy .openviking directory; run `threadnote migrate`',
      name: 'legacy home override',
      status: 'fail',
    });
  }
  checks.push(
    yield* safeDoctorCheck(
      'canonical store',
      fs.exists(layout.canonicalRoot).pipe(
        Effect.map(exists => ({
          detail: layout.canonicalRoot,
          name: 'canonical store',
          status: exists ? ('ok' as const) : ('warn' as const),
        })),
      ),
    ),
  );
  return checks;
});

export const sharedTeamsCheck = Effect.fn('lifecycle.sharedTeamsCheck')(function* (
  config: Pick<RuntimeConfig, 'agentContextHome'>,
) {
  const fs = yield* FileSystem.FileSystem;
  const file = (yield* Path.Path).join(config.agentContextHome, 'share', 'teams.json');
  const failed = (reason: string) => ({
    detail: `${reason}. Shared notes are not synchronized. Correct the file, or move it away and run \`threadnote share init <remote-url>\` for each team`,
    name: 'shared teams',
    status: 'fail' as const,
  });
  // Other commands read a file that is empty or that they cannot open as a home without teams.
  if ((yield* fs.exists(file)) && EffectString.trim(yield* fs.readFileString(file)) === '')
    return failed(`${file} is empty`);
  return yield* readTeamsFile(config).pipe(
    Effect.map(({teams}) => ({
      detail: `${EffectRecord.size(teams)} team(s)`,
      name: 'shared teams',
      status: 'ok' as const,
    })),
    // A file that is not JSON is thrown.
    Effect.catchDefect(error => Effect.succeed(failed(errorMessage(error)))),
  );
});

/** Read-only and fail-soft: doctor never creates consent state or contacts the configured endpoint. */
export const telemetryDoctorCheck = Effect.fn('lifecycle.telemetryDoctorCheck')(function* (
  config: Pick<RuntimeConfig, 'agentContextHome'>,
) {
  const system = yield* SystemInfo;
  const loaded = yield* Effect.result(readTelemetryConfiguration(config));
  if (Result.isFailure(loaded)) {
    const renewal = yield* readTelemetryConsentRenewal(config).pipe(Effect.orElseSucceed(() => undefined));
    if (renewal !== undefined) {
      return {
        detail: `disabled; consent v${renewal.consentVersion} needs explicit renewal for v${TELEMETRY_CONSENT_VERSION}; run \`threadnote telemetry enable\`, then \`threadnote telemetry enable --apply\` after review`,
        name: 'anonymous telemetry',
        status: 'warn' as const,
      };
    }
    return {
      detail: 'invalid or unreadable configuration; telemetry fails closed',
      name: 'anonymous telemetry',
      status: 'warn' as const,
    };
  }
  if (loaded.success?.enabled !== true) {
    return {
      detail: 'disabled; no telemetry is sent',
      name: 'anonymous telemetry',
      status: 'ok' as const,
    };
  }
  const optOut = telemetryEnvironmentOptOut(system.environment());
  return {
    detail:
      optOut === undefined
        ? `enabled by explicit consent${loaded.success.autoAccept === true ? ' with automatic future scope acceptance' : ''}; endpoint ${loaded.success.endpoint}`
        : `persisted consent enabled but suppressed by ${optOut}`,
    name: 'anonymous telemetry',
    status: 'ok' as const,
  };
});

/** Reports only a pending move, for example after an update that asked no person or that stopped. */
const workflowRecordsDoctorChecks = (config: RuntimeConfig) =>
  Effect.map(hasUnmigratedWorkflowRecords(config), pending =>
    pending
      ? [
          {
            detail:
              'records of workflow runs are still in memory and slow recall; run `threadnote migrate-workflow-records --apply`',
            name: 'workflow records',
            status: 'warn' as const,
          },
        ]
      : [],
  );

/** Unused data is no defect, so a healthy installation keeps the status `ok`. */
const codeGraphDataDoctorChecks = (config: RuntimeConfig) =>
  Effect.map(codeGraphDataBytes(config), bytes =>
    bytes === 0
      ? []
      : [
          {
            detail: `${formatBytes(bytes)}, not used while the code graph is off; to delete it, run \`threadnote graph purge --all --apply\``,
            name: 'code graph data',
            status: 'ok' as const,
          },
        ],
  );

function safeDoctorCheck<R>(
  name: string,
  check: Effect.Effect<DoctorCheck, unknown, R>,
): Effect.Effect<DoctorCheck, never, R> {
  return check.pipe(
    Effect.catch(cause =>
      Effect.succeed({
        detail: failedDoctorCheckDetail(cause),
        name,
        status: 'fail' as const,
      }),
    ),
  );
}

function safeDoctorChecks<R>(
  name: string,
  checks: Effect.Effect<readonly DoctorCheck[], unknown, R>,
): Effect.Effect<readonly DoctorCheck[], never, R> {
  return checks.pipe(
    Effect.catch(cause => Effect.succeed([{detail: failedDoctorCheckDetail(cause), name, status: 'fail' as const}])),
  );
}

const failedDoctorCheckDetail = (cause: unknown) =>
  `this check could not run: ${errorMessage(cause)}; correct the cause, then run \`threadnote doctor\` again`;

export const runInstall = Effect.fn('lifecycle.install')(function* (config: RuntimeConfig, options: RunInstallOptions) {
  const dryRun = options.dryRun === true;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const runningRoot = options.skipReleaseLifecycle === true ? undefined : yield* toolRoot();
  const releaseRoot =
    runningRoot !== undefined && (yield* hasStandaloneExecutable(runningRoot)) ? runningRoot : undefined;
  if (runningRoot !== undefined && releaseRoot === undefined) {
    yield* Console.warn(
      'WARN this Threadnote has no standalone executable (for example, it runs from source). Command launchers and installed releases were not changed. To get the `threadnote` command, install a stable or beta GitHub release.',
    );
  }
  if (releaseRoot !== undefined) {
    const legacyCleanup = yield* planLegacyInstallationCleanup();
    const committed = yield* withStandaloneInstallationLock(
      Effect.gen(function* () {
        yield* activateStandaloneRelease(releaseRoot, dryRun);
        yield* applyLegacyInstallationCleanup(legacyCleanup, dryRun);
        yield* installCommandShim(dryRun, releaseRoot, config.agentContextHome);
        const active = dryRun ? undefined : yield* activeInstalledRelease();
        const candidate = dryRun
          ? undefined
          : yield* fs.realPath(releaseRoot).pipe(Effect.orElseSucceed(() => undefined));
        return active && active.releaseRoot === candidate ? active.version : undefined;
      }),
      dryRun,
    );
    if (committed !== undefined) yield* reconcileActivatedCodexMcp(config, committed);
  }
  const layoutMigration = yield* migrateThreadnoteStorageLayout({
    apply: !dryRun,
    home: config.agentContextHome,
  });
  if (layoutMigration.action === 'dry_run') {
    yield* Console.log(
      `Would migrate ${layoutMigration.accounts} account(s) from the beta.1 canonical-store layout into ~/.threadnote/data.`,
    );
  } else if (layoutMigration.action === 'would_repair_marker') {
    yield* Console.log('Would restore the current Threadnote storage layout marker from its completed receipt.');
  } else if (layoutMigration.action === 'migrated' || layoutMigration.action === 'resumed') {
    yield* Console.log(
      `${layoutMigration.action === 'resumed' ? 'Resumed' : 'Migrated'} ${layoutMigration.accounts} account(s) into the Threadnote storage layout.`,
    );
  } else if (layoutMigration.action === 'repaired_marker') {
    yield* Console.log('Restored the current Threadnote storage layout marker from its completed receipt.');
  }
  const modelMigration = yield* migrateLegacyLocalModels({
    apply: !dryRun,
    home: config.agentContextHome,
  });
  if (modelMigration.action === 'dry_run') {
    yield* Console.log(`Would preserve installed local model(s): ${EffectArray.join(modelMigration.models, ', ')}.`);
  } else if (modelMigration.action === 'migrated' || modelMigration.action === 'resumed') {
    yield* Console.log(`Preserved installed local model(s): ${EffectArray.join(modelMigration.models, ', ')}.`);
  }
  yield* stopVerifiedLegacyLocalAi({dryRun});
  if (dryRun)
    for (const directory of privateHomeDirectories(path, config))
      yield* Console.log(`Would ensure private directory: ${directory}`);
  yield* reportPrivateHome(yield* ensurePrivateHome(config, {dryRun}), dryRun);
  if (dryRun) yield* Console.log(`Would write storage layout v${THREADNOTE_STORAGE_LAYOUT_VERSION} receipt.`);
  else yield* writeLayoutReceipt(fs, path, config.agentContextHome);
  const embedding = yield* provisionCoreEmbedding(config, {dryRun});
  const recallSelection = yield* readModelSelection(config.agentContextHome);
  const recallModelId = selectedEmbeddingModelId(recallSelection, 'recall') ?? embedding.manifest.id;
  const recallManifest = yield* (yield* LocalModelCatalog).get(recallModelId);
  if (dryRun && options.skipRecallIndexes !== true) {
    yield* Console.log(
      `Would build the lexical SQLite index and queue ${recallManifest.id} document embeddings for idle background work.`,
    );
  } else if (!dryRun && options.skipRecallIndexes !== true) {
    // Setup makes the list of a home without notes, and its undo removes only a list that it made.
    const {documentCount, vectors} = yield* maintainRecallIndexes(
      (yield* hasLocalMemoryNotes(config)) ? yield* ensureHomeManifest(config) : config,
      recallManifest,
    );
    yield* Console.log(
      `Recall lexical index ready: ${documentCount} document(s). ${vectors.queued ? `Document embeddings queued for idle background work. Model: ${recallManifest.id}.` : 'Vector index current.'}`,
    );
  }
  if (options.start !== false) {
    yield* Console.log(
      'Threadnote uses local storage and a supervised on-demand inference worker; no background server is required.',
    );
  }
  if (options.printCompletion !== false) {
    // A registry that cannot be read does not prove that no agent is connected.
    const unconnected = yield* readAgentIntegrationRegistry(config).pipe(
      Effect.map(
        registry =>
          registeredAgentClients(registry).length === 0 && EffectRecord.keys(registry?.surfaces ?? {}).length === 0,
      ),
      Effect.orElseSucceed(() => false),
    );
    // The install scripts end with this step themselves, with a command that also works without PATH.
    const nextStep = unconnected && (yield* SystemInfo).environment().THREADNOTE_INSTALL_SCRIPT === undefined;
    yield* Console.log(
      dryRun
        ? 'Dry run complete. Run without --dry-run to initialize the Threadnote home.'
        : `Install complete. Document embeddings run when idle.${nextStep ? ` Next, ${CONNECT_AGENT_STEP}` : ''}`,
    );
  }
  if (releaseRoot !== undefined) {
    yield* withStandaloneInstallationLock(
      pruneStandaloneReleases(releaseRoot, dryRun, config.agentContextHome),
      dryRun,
    );
  }
  yield* queueAutomaticModelSetup(config.agentContextHome, {dryRun, modelSetup: options.modelSetup});
  // Repair and setup run doctor, which gives this message.
  if (options.printCompletion !== false) yield* warnOtherUserNotes(config);
  return embedding;
});

export const runRepair = Effect.fn('lifecycle.repair')(function* (initial: RuntimeConfig, options: RunRepairOptions) {
  const dryRun = options.dryRun === true;
  // An update runs repair, so the index of an updated home gets the list of the home.
  const config = dryRun ? initial : yield* ensureHomeManifest(initial);
  yield* Console.log('Repairing the self-contained Threadnote home.');
  const embedding = yield* runInstall(config, {
    dryRun,
    printCompletion: false,
    modelSetup: false,
    skipRecallIndexes: true,
    // Repair restores routing to the installed owner. Only install/update may
    // activate or prune standalone releases.
    skipReleaseLifecycle: true,
    start: false,
  });
  const repairLaunchers = Effect.gen(function* () {
    const activeRelease = yield* activeInstalledRelease();
    if (!activeRelease) {
      yield* Console.warn('WARN no validated active standalone release; command launchers were not changed');
    } else if (!(yield* hasStandaloneExecutable(activeRelease.releaseRoot))) {
      yield* Console.warn(
        'WARN the executable of the active Threadnote release is missing; command launchers were not changed. Reinstall Threadnote from a stable or beta GitHub release.',
      );
    } else {
      yield* installCommandShim(dryRun, activeRelease.releaseRoot, config.agentContextHome);
      return activeRelease.version;
    }
  });
  const repairRelease = yield* withStandaloneInstallationLock(
    repairLaunchers,
    dryRun || options.skipReleaseLifecycle === true,
  );
  let recall: RecallPreparationOutcome | undefined;
  if (!dryRun) {
    const authorizationKey = yield* loadRecallVectorAuthorizationKey(config);
    const selection = yield* readModelSelection(config.agentContextHome);
    const recallModelId = selectedEmbeddingModelId(selection, 'recall') ?? embedding.manifest.id;
    const recallManifest = yield* (yield* LocalModelCatalog).get(recallModelId);
    const verifyInputs = Effect.gen(function* () {
      if (
        selectedEmbeddingModelId(yield* readModelSelection(config.agentContextHome), 'recall') !== recallModelId ||
        (yield* loadRecallVectorAuthorizationKey(config)) !== authorizationKey
      ) {
        return yield* LifecycleOperationError.make({
          message: 'Recall inputs changed during preparation. Run `threadnote repair` again.',
        });
      }
    });
    recall = yield* prepareRecallIndexes(config, recallManifest, authorizationKey, verifyInputs, {repair: true}).pipe(
      Effect.tapError(cause =>
        Console.error(`Recall repair failure diagnostic: ${JSON.stringify(recallIndexRepairFailureDiagnostic(cause))}`),
      ),
      Effect.mapError(cause =>
        LifecycleOperationError.make({message: `Recall index repair failed: ${errorMessage(cause)}`}),
      ),
    );
  } else {
    yield* Console.log('Would synchronously rebuild lexical and vector recall indexes from canonical documents.');
  }
  if (options.coreOnly === true) {
    yield* Console.log('Skipping host instructions, hooks, and MCP client repair (--core-only).');
  }
  if (options.skipAgentIntegrations !== true && options.coreOnly !== true) {
    const inferredMcpClients = yield* inferConfiguredMcpClients(config);
    yield* migrateLegacyAgentIntegrations(config, inferredMcpClients, dryRun);
    const repairedIntegrationClients = yield* repairAgentIntegrations(config, dryRun);
    if (
      options.mcp === undefined ||
      ['all', 'available'].includes(Effect2.pipe(options.mcp, EffectString.trim, EffectString.toLowerCase))
    ) {
      yield* repairRegisteredAgentAdapters(config, dryRun, {skipCodexMcp: true});
    }
    const registry = yield* readAgentIntegrationRegistry(config);
    const registeredClients = registry === undefined ? inferredMcpClients : registeredAgentClients(registry);
    const repairableClients = repairableAgentClients(registry);
    const defaultMcpClients =
      registeredClients.includes('codex') && !repairableClients.includes('codex')
        ? [...repairableClients, 'codex']
        : repairableClients;
    const receipts = EffectRecord.fromEntries(
      EffectArray.flatMap(registeredClients, agent =>
        registry?.hosts[agent]?.mcp === undefined ? [] : [[agent, registry.hosts[agent].mcp]],
      ),
    );
    const requestedMcpClients =
      options.mcp ?? (defaultMcpClients.length === 0 ? 'none' : EffectArray.join(defaultMcpClients, ','));
    const mcpClients = yield* resolveMcpClients(requestedMcpClients, 'repair', receipts);
    yield* repairRegisteredMcpClients(config, registry, mcpClients, dryRun, repairRelease ?? null);
    if (
      repairedIntegrationClients.length === 0 &&
      registeredClients.length === 0 &&
      EffectRecord.keys(registry?.surfaces ?? {}).length === 0
    ) {
      yield* Console.log(`No agent is connected. Connect one, ${CONNECT_AGENT_STEP}`);
    }
    yield* applyHookDefaults(config, {dryRun});
    yield* reconcileClaudePluginManifests({dryRun});
  }
  let completion: CodeGraphRepairCompletion | undefined;
  if (codeGraphEnabled(config))
    yield* withProgressLine(
      formatCodeGraphRepairProgressLine({current: 0, phase: 'checking', total: 1}, dryRun),
      update =>
        repairCodeGraphIndexes(
          config.agentContextHome,
          dryRun,
          progress => update(formatCodeGraphRepairProgressLine(progress, dryRun)),
          result => Effect.sync(() => void (completion = result)),
          {migrateSchema: true, mode: options.deep === true ? 'deep' : 'quick'},
        ),
    ).pipe(
      Effect.mapError(cause =>
        LifecycleOperationError.make({message: `Native code graph repair failed: ${errorMessage(cause)}`}),
      ),
    );
  if (completion !== undefined) {
    yield* Console.log(codeGraphRepairSummaryMessage(completion.summary, dryRun));
    yield* runDoctor(config, {codeGraphCheck: completion.doctorCheck, dryRun, strict: false});
  } else if (!codeGraphEnabled(config)) {
    yield* runDoctor(config, {dryRun, strict: false});
  } else yield* warnOtherUserNotes(config);
  if (options.postUpdate !== false) {
    yield* maybeRunPostUpdateAfterRepair(config, {dryRun});
  }
  if (!dryRun && options.coreOnly !== true && options.skipAgentIntegrations !== true)
    yield* recordCompletedSetup(config);
  if ((yield* movedHomeProblem(config)) !== undefined)
    yield* Console.warn(
      'WARN Repair is complete, except the development workflows. Do the steps in the `development workflows` line of ' +
        `doctor. To see it again, run: ${doctorCommand((yield* SystemInfo).platform, config.agentContextHome)}`,
    );
  return {recall};
});

/**
 * The steps of `threadnote install` after the home is ready. The installer scripts run that command. The setup stays
 * incomplete when a connected agent is not up to date.
 */
export const finishInstall = Effect.fn('lifecycle.finishInstall')(function* (
  config: RuntimeConfig,
  {choice, dryRun}: {readonly choice?: 'off' | 'on'; readonly dryRun: boolean},
) {
  const agentsCurrent = yield* refreshAgentsAfterInstall(config, dryRun);
  yield* maybeRunPostUpdateAfterRepair(config, {dryRun});
  if (!dryRun) yield* showCodeGraphOffNotice(config);
  yield* applyHookDefaults(config, {choice, dryRun, reportOptOut: true});
  yield* reconcileClaudePluginManifests({dryRun});
  if (agentsCurrent && !dryRun) yield* recordCompletedSetup(config);
});

/**
 * An installation over an earlier version also updates the instructions and skills of connected agents, as an update
 * does. A failure gives a warning, because the installation itself is complete.
 */
const refreshAgentsAfterInstall = Effect.fn('lifecycle.refreshAgentsAfterInstall')(
  function* (config: RuntimeConfig, dryRun: boolean) {
    if ((yield* readAgentIntegrationRegistry(config)) !== undefined) {
      yield* repairAgentIntegrations(config, dryRun);
      yield* repairRegisteredAgentAdapters(config, dryRun, {skipCodexMcp: true});
    }
    if (dryRun || EffectRecord.keys((yield* readHomeIndex(config)).index?.targets ?? {}).length === 0) return;
    const prepared = yield* withStandaloneInstallationLock(
      Effect.gen(function* () {
        const active = yield* activeInstalledRelease();
        return active && (yield* prepareReleaseDevSkills(config, active.releaseRoot, active.version));
      }),
      false,
    );
    if (prepared !== undefined) yield* refreshReleaseDevSkills(config, prepared);
  },
  effect =>
    effect.pipe(
      Effect.as(true),
      Effect.catch(cause =>
        Console.warn(
          isMovedHome(cause)
            ? `WARN ${cause.message}`
            : `WARN The instructions and skills of your agents are not up to date: ${errorMessage(cause)}. Run: threadnote update`,
        ).pipe(Effect.as(false)),
      ),
    ),
);

export const repairRegisteredMcpClients = Effect.fn('lifecycle.repairRegisteredMcpClients')(function* (
  config: RuntimeConfig,
  registry: AgentIntegrationRegistry | undefined,
  mcpClients: readonly AgentClient[],
  dryRun: boolean,
  /** null means the locked launcher-restoration step found no eligible release. */
  expectedRelease?: string | null,
) {
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  const personalHome = isPersonalThreadnoteHome(config.agentContextHome, system.homeDirectory, (...parts) =>
    path.resolve(...parts),
  );
  // The agent entry of a moved home is repaired without its workflows. `runRepair` reports them at the end.
  const withoutWorkflows = !dryRun && (yield* movedHomeProblem(config)) !== undefined;
  for (const client of mcpClients) {
    const receipt = registry?.hosts[client];
    if (client === 'codex') {
      if (expectedRelease === null && !dryRun) {
        yield* Console.warn('Codex MCP configuration deferred. No validated active Threadnote release is available.');
      } else {
        yield* reconcileActivatedCodexMcp(config, expectedRelease ?? undefined, {dryRun});
      }
      continue;
    }
    if (!personalHome && (client === 'cursor' || client === 'copilot')) {
      yield* Console.log(`Skipping ${client} MCP repair for non-personal THREADNOTE_HOME.`);
      continue;
    }
    if (receipt?.mcp.repair !== true || receipt.mcp.toolset === undefined) {
      yield* Console.log(
        `WARN ${client} MCP settings predate repair receipts; run threadnote mcp-install ${client} --apply to manage them.`,
      );
      continue;
    }
    const project = client === 'cursor' || client === 'copilot' || client === 'omp' ? receipt.mcp.cwd : undefined;
    const problem = yield* mcpConfigFileProblem(client, project, receipt.mcp.hostRoot);
    if (problem !== undefined) {
      yield* Console.warn(
        `WARN ${problem} Threadnote did not change this file. Correct it, then run: threadnote repair`,
      );
      continue;
    }
    const repair = runMcpInstall(
      config,
      client,
      {
        apply: !dryRun,
        setupLockHeld: withoutWorkflows,
        cwd: receipt.mcp.cwd,
        dryRunApplyCommand: 'threadnote repair',
        hostRoot: receipt.mcp.hostRoot,
        name: receipt.mcp.name,
        project,
        scope: receipt.mcp.scope,
        toolset: receipt.mcp.toolset,
      },
      'repair',
    );
    yield* withoutWorkflows ? withSetupMutationLock(config.agentContextHome, repair) : repair;
  }
});

export const runDevelopmentInstallIntegrationActivation = Effect.fn(
  'lifecycle.developmentInstallIntegrationActivation',
)(function* (config: RuntimeConfig, expectedVersion: string) {
  const requireExpectedActive = Effect.gen(function* () {
    if ((yield* activeInstalledVersion()) !== expectedVersion) {
      return yield* LifecycleOperationError.make({
        message: 'The active release changed during development integration activation.',
      });
    }
  });
  yield* requireExpectedActive;
  const inferredMcpClients = yield* inferConfiguredMcpClients(config);
  yield* migrateLegacyAgentIntegrations(config, inferredMcpClients, false);
  yield* repairAgentIntegrations(config, false);
  yield* repairRegisteredAgentAdapters(config, false, {skipCodexMcp: true});
  const incomplete = EffectArray.filter(
    yield* agentAdapterDoctorChecks(config, inferredMcpClients, {
      includeRetainedUnsupported: false,
    }),
    check => check.status !== 'ok' && check.linkedInstructions !== true,
  );
  if (incomplete.length > 0) {
    return yield* LifecycleOperationError.make({
      message: `Development agent integration activation remains incomplete: ${EffectArray.join(
        EffectArray.map(incomplete, check => check.name),
        ', ',
      )}.`,
    });
  }
  yield* requireExpectedActive;
});

/**
 * Repairs version-derived state while the development installer owns the
 * installation lock. Unlike ordinary repair, this never activates or prunes a
 * release, changes no host integration, and fails if the installer's exact
 * target is not active. It does not record a completed setup, because it does
 * not offer the post-update migrations.
 */
export const runDevelopmentInstallRepair = Effect.fn('lifecycle.developmentInstallRepair')(function* (
  config: RuntimeConfig,
  expectedVersion: string,
) {
  const requireExpectedActive = Effect.gen(function* () {
    if ((yield* activeInstalledVersion()) !== expectedVersion) {
      return yield* LifecycleOperationError.make({
        message: 'The active release changed during development installer repair.',
      });
    }
  });
  yield* requireExpectedActive;
  const result = yield* runRepair(config, {
    mcp: 'none',
    skipAgentIntegrations: true,
    postUpdate: false,
    skipReleaseLifecycle: true,
  });
  yield* requireExpectedActive;
  return result.recall;
});

export function runDevelopmentInstallMaintenance(
  config: RuntimeConfig,
  expectedVersion: string,
  activateIntegrations: boolean,
) {
  return activateIntegrations
    ? runDevelopmentInstallIntegrationActivation(config, expectedVersion)
    : runDevelopmentInstallRepair(config, expectedVersion);
}

const maintainRecallIndexes = Effect.fn('lifecycle.maintainRecallIndexes')(function* (
  config: RuntimeConfig,
  manifest: LocalModelManifest,
) {
  return yield* Effect.acquireUseRelease(
    startProgress('Building lexical recall index from canonical documents.'),
    progress =>
      Effect.gen(function* () {
        const index = yield* loadRecallIndexData(config, {
          includeInactive: false,
          memoryIds: [],
          onProgress: state => progress.update(recallProgressMessage(state)).pipe(Effect.ignore),
        });
        const current =
          (yield* vectorIndexGenerationReadiness(
            config.agentContextHome,
            manifest,
            index.generation,
            yield* loadRecallVectorAuthorizationKey(config),
          )) === 'current';
        if (!current) yield* requestRecallEmbeddings(config);
        return {documentCount: index.corpusStatistics.documentCount, vectors: {queued: !current}};
      }),
    progress => progress.stop,
  );
});

function recallProgressMessage(progress: RecallIndexProgress): string {
  if (progress.phase === 'activating') {
    return `Activating lexical recall index with ${progress.documentCount} document(s).`;
  }
  const percentage = progress.total === 0 ? 100 : Math.floor((progress.completed / progress.total) * 100);
  if (progress.phase === 'indexing') {
    return `Building lexical recall index: ${progress.completed}/${progress.total} changed document(s) indexed (${percentage}%; ${progress.scanned} canonical document(s) scanned).`;
  }
  return `Writing lexical recall postings: ${progress.completed}/${progress.total} changed document(s) (${percentage}%), ${progress.removed} stale document(s) removed.`;
}

function codeGraphRepairSummaryMessage(
  summary: {
    readonly databases: number;
    readonly deferredDatabases: number;
    readonly discarded: number;
    readonly migratedDatabases: number;
    readonly obsoleteStoreBytes: number;
    readonly obsoleteStoreCheckouts: number;
    readonly obsoleteStoreFiles: number;
    readonly removedIncompleteSnapshots: number;
    readonly removedTemporaryFiles: number;
    readonly unsafeObsoleteEntries: number;
  },
  dryRun: boolean,
): string {
  return (
    `${dryRun ? 'Would repair' : 'Repaired'} ${summary.databases} native code graph database(s): ` +
    (summary.deferredDatabases > 0 ? `${summary.deferredDatabases} deferred, ` : '') +
    (summary.migratedDatabases > 0 ? `${summary.migratedDatabases} schema migration(s), ` : '') +
    `${summary.discarded} disposable rebuild(s), ` +
    `${summary.removedIncompleteSnapshots} incomplete snapshot(s), ` +
    `${summary.removedTemporaryFiles} temporary graph file(s).` +
    (summary.obsoleteStoreFiles > 0
      ? ` Preserved ${summary.obsoleteStoreFiles} obsolete store file(s), ${summary.obsoleteStoreBytes} byte(s), ` +
        `across ${summary.obsoleteStoreCheckouts} checkout(s); remove explicitly with \`threadnote graph purge --obsolete\`.`
      : '') +
    (summary.unsafeObsoleteEntries > 0
      ? ` ${summary.unsafeObsoleteEntries} unsafe obsolete-shaped entry/entries require manual review.`
      : '')
  );
}

export const runStart = Effect.fn('lifecycle.start')(function* (_config: RuntimeConfig, options: StartOptions) {
  yield* Console.log(
    options.dryRun
      ? 'Would verify the self-contained runtime; no daemon would be started.'
      : 'Threadnote is self-contained and starts on demand; no daemon is required.',
  );
});

export const runStop = Effect.fn('lifecycle.stop')(function* (_config: RuntimeConfig, options: ForgetOptions) {
  yield* Console.log(
    options.dryRun
      ? 'Would stop nothing; Threadnote runs no background service.'
      : 'Nothing to stop: Threadnote runs no background service.',
  );
  yield* Console.log(
    'To stop the hooks of one agent: threadnote install-hooks claude --remove --apply (or codex, or cursor)\n' +
      'To remove Threadnote from all agents: threadnote uninstall (preview with --dry-run)',
  );
});

export const runUninstall = Effect.fn('lifecycle.uninstall')(function* (
  config: RuntimeConfig,
  options: UninstallOptions,
) {
  const dryRun = options.dryRun === true;
  yield* failForMovedHome(config, 'uninstall');
  yield* dryRun
    ? runUninstallInTransaction(config, options)
    : withDevSkillsRemovalLease(config, lease =>
        withAgentIntegrationLock(config, runUninstallInTransaction(config, options, lease)),
      );
});

const runUninstallInTransaction = Effect.fn('lifecycle.uninstallInTransaction')(function* (
  config: RuntimeConfig,
  options: UninstallOptions,
  lease?: DevSkillsMutationLease,
) {
  const dryRun = options.dryRun === true;
  if (options.eraseMemories === true && options.preserveMemories === true) {
    return yield* LifecycleOperationError.make({
      message: 'Use either --erase-memories or --preserve-memories, not both.',
    });
  }
  const registry = yield* readAgentIntegrationRegistry(config);
  const registeredClients = registeredAgentClients(registry);
  if (
    EffectRecord.keys(registry?.surfaces ?? {}).length > 0 &&
    options.mcp !== undefined &&
    !['all', 'available'].includes(Effect2.pipe(options.mcp, EffectString.trim, EffectString.toLowerCase))
  ) {
    return yield* LifecycleOperationError.make({
      message:
        'Managed agent surfaces remain outside the requested MCP selection; remove them with threadnote agents remove <surface> --apply first, or uninstall without --mcp.',
    });
  }
  const selectedMcpClients =
    options.mcp ?? (registeredClients.length === 0 ? 'available' : EffectArray.join(registeredClients, ','));
  const receipts = EffectRecord.fromEntries(
    EffectArray.flatMap(registeredClients, agent =>
      registry?.hosts[agent]?.mcp === undefined ? [] : [[agent, registry.hosts[agent].mcp]],
    ),
  );
  // A file that cannot be edited stops the removal later, when the entries of other agents are already gone.
  const problems = yield* agentFileProblems(registry);
  if (problems.length > 0) {
    const message = `${EffectArray.join(
      EffectArray.map(problems, problem => `${problem} Correct this file.`),
      '\n',
    )} Then run this command again.`;
    if (!dryRun) return yield* LifecycleOperationError.make({message});
    yield* Console.log(`WARN ${message}`);
    return;
  }
  if (!dryRun) yield* stopModelSetup(config.agentContextHome);
  const removedClients = yield* removeMcpConfigs(selectedMcpClients, dryRun, receipts);
  const retainedClients = EffectArray.filter(registeredClients, client => !removedClients.includes(client));
  if (retainedClients.length > 0) {
    const message =
      `Could not remove MCP configuration for ${EffectArray.join(retainedClients, ', ')}; ` +
      'preserving command launchers, host artifacts, and receipts for retry.';
    if (dryRun) {
      yield* Console.log(`WARN ${message}`);
      return;
    }
    return yield* LifecycleOperationError.make({message: message});
  }
  yield* removeMcpSnippets(config, dryRun);
  yield* removeManagedHooks(config, registry?.hosts.omp?.mcp.hostRoot, dryRun);
  yield* removeClaudePluginManifests({dryRun});
  yield* removeRegisteredAgentAdaptersInTransaction(config, dryRun, true);
  const workflows = yield* removeOwnedDevSkills(config, {dryRun, lease});
  for (const workflow of workflows) {
    yield* Console.log(
      `${dryRun ? 'Would remove' : 'Removed enrollment for'} development workflows: ${workflow.target.surfaceId} (${workflow.target.skillRoot})`,
    );
    if ('retainedPaths' in workflow && workflow.retainedPaths.length > 0)
      yield* Console.log(`Kept the workflow files that you changed: ${EffectArray.join(workflow.retainedPaths, ', ')}`);
  }
  for (const line of yield* keptDevSkillsText(config, workflows, dryRun)) yield* Console.log(line);
  yield* removeCommandShim(dryRun);
  yield* removeAgentIntegrationsInTransaction(config, dryRun);
  if (options.eraseMemories === true) yield* eraseThreadnoteHome(config.agentContextHome, dryRun);
  yield* printUninstallSummary({dryRun, erased: options.eraseMemories === true, home: config.agentContextHome});
});

/** The problem of each agent file that uninstall must edit. */
const agentFileProblems = Effect.fn('lifecycle.agentFileProblems')(function* (
  registry: AgentIntegrationRegistry | undefined,
) {
  const problems: (string | undefined)[] = [];
  for (const client of registeredAgentClients(registry)) {
    const mcp = registry?.hosts[client]?.mcp;
    if (mcp?.transport === 'cli' || mcp?.external === true) continue;
    const project = client === 'omp' ? mcp?.cwd : undefined;
    problems.push(yield* mcpConfigFileProblem(client, project, mcp?.hostRoot, 'remove'));
  }
  for (const [id, receipt] of EffectRecord.toEntries(registry?.surfaces ?? {}))
    if (getAgentAdapter(id)) problems.push(yield* agentSurfaceFileProblem(receipt, 'remove'));
  return EffectArray.filter(problems, problem => problem !== undefined);
});

function manifestCheck(manifestPath: string) {
  return readSeedManifest(manifestPath).pipe(
    Effect.as({detail: manifestPath, name: 'seed manifest', status: 'ok' as const}),
    Effect.catch(cause =>
      Effect.succeed({
        detail: errorMessage(cause),
        name: 'seed manifest',
        status: 'warn' as const,
      }),
    ),
  );
}

type RecallLexicalCatchUp = 'none' | 'queued' | 'blocked';

/** Lexical work of this user that waits for the background worker, and still has retry budget. */
const queuedLexicalWork = Effect.fn('lifecycle.queuedLexicalWork')(function* (config: RuntimeConfig) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.realPath(config.agentContextHome);
  const directory = path.join(home, 'recall', RECALL_LEXICAL_DEMAND_DIRECTORY);
  if (!(yield* fs.exists(directory))) return [];
  const scopes = yield* Effect.forEach(yield* fs.readDirectory(directory), filename =>
    readRecallLexicalScope(home, filename).pipe(Effect.orElseSucceed(() => undefined)),
  );
  return EffectArray.filter(
    EffectArray.filter(scopes, scope => scope !== undefined),
    scope => scope.account === config.account && scope.user === config.user,
  );
});

const dropLexicalWorkOfOtherLists = Effect.fn('lifecycle.dropLexicalWorkOfOtherLists')(
  function* (config: RuntimeConfig) {
    for (const scope of yield* queuedLexicalWork(config))
      if (scope.manifestPath !== config.manifestPath && scope.revision !== undefined)
        yield* completeRecallLexicalRefresh(scope, scope.revision);
  },
  effect => Effect.ignore(effect),
);

/**
 * A lexical index behind concurrent canonical writes converges while durable demand for its
 * active scope is pending and the background worker can run. Read-only: no wake or new demand.
 */
export const recallLexicalCatchUpState = Effect.fn('lifecycle.recallLexicalCatchUpState')(
  function* (config: RuntimeConfig, status: RecallIndexStatus) {
    // Only an index that exists and is behind canonical writes is catching up; a missing one is not.
    if (status.ready || status.reason !== 'canonical documents changed; run `threadnote repair`')
      return 'none' as const;
    const pending = EffectArray.findFirst(
      yield* queuedLexicalWork(config),
      scope => !scope.includeInactive && scope.work === undefined,
    );
    if (Option.isNone(pending)) return 'none' as const;
    const control = yield* recallEmbeddingWorkerControlState(pending.value.agentContextHome);
    return control.state === 'legacy-owner' || control.state === 'unavailable'
      ? ('blocked' as const)
      : ('queued' as const);
  },
  Effect.catchCauseIf(
    cause => !Cause.hasInterrupts(cause),
    () => Effect.succeed('none' as const),
  ),
);

export function recallIndexCheck(status: RecallIndexStatus, catchUp: RecallLexicalCatchUp): DoctorCheck {
  if (!status.ready && catchUp === 'queued') {
    return {
      detail: `${status.documentCount} canonical document(s); catching up with concurrent memory changes; background maintenance queued`,
      name: 'lexical recall index',
      status: 'warn',
    };
  }
  if (!status.ready) {
    return {
      detail: status.reason ?? 'not ready; run `threadnote repair`',
      name: 'lexical recall index',
      status: 'fail',
    };
  }
  const skipped = status.skippedOversizedDocumentCount ?? 0;
  return {
    detail:
      `${status.documentCount} canonical document(s); generation ${status.generation ?? 'unknown'}` +
      (skipped > 0 ? `; ${skipped} document(s) over 512 KiB omitted` : ''),
    name: 'lexical recall index',
    status: skipped > 0 ? 'warn' : 'ok',
  };
}

/**
 * The manifest and installation of a model that recall or graph can use, or undefined for the definitive unusable
 * states: unknown to the catalog, not an embedding model, not installed, or an unexpected size. Store I/O errors
 * propagate, so doctor reports them as failures.
 */
export const usableEmbeddingModel = Effect.fn('lifecycle.usableEmbeddingModel')(function* (
  config: RuntimeConfig,
  modelId: string,
) {
  const catalog = yield* LocalModelCatalog;
  const manifest = yield* catalog.get(modelId).pipe(Effect.catchTag('ModelManifestInvalid', () => Effect.undefined));
  if (manifest === undefined || manifest.role !== 'embedding') return undefined;
  const installed = yield* (yield* LocalModelStore).status(config.agentContextHome, manifest);
  return installed.installed && installed.bytes === manifest.size ? {installed, manifest} : undefined;
});

function embeddingModelCheck(config: RuntimeConfig) {
  return Effect.gen(function* () {
    const selection = yield* readModelSelection(config.agentContextHome);
    const modelId = selectedEmbeddingModelId(selection, codeGraphEnabled(config) ? 'graph' : 'recall');
    if (!modelId) {
      return {
        detail: 'missing; run `threadnote repair` to install the core embedding model',
        name: 'embedding model',
        status: 'warn' as const,
      };
    }
    const usable = yield* usableEmbeddingModel(config, modelId);
    if (usable === undefined) {
      return {
        detail: `${modelId} is unknown, not an embedding model, not installed, or has an unexpected size; run \`threadnote repair\``,
        name: 'embedding model',
        status: 'warn' as const,
      };
    }
    const {installed, manifest} = usable;
    if ((yield* sha256FileHex(installed.path)) !== manifest.sha256) {
      return {
        detail: `${manifest.id} failed verification; run \`threadnote repair\``,
        name: 'embedding model',
        status: 'warn' as const,
      };
    }
    return {
      detail: `${manifest.id}; ${manifest.dimensions ?? 0} dimensions; verified`,
      name: 'embedding model',
      status: 'ok' as const,
    };
  });
}

function formatRecallVectorStatusDetails(report: VectorIndexReadReport, refresh?: RecallVectorRefreshRecord): string {
  const detail = `read state ${report.state}; waiting ${report.waitingCount ?? 'unknown'}`;
  const reason =
    report.reason === undefined
      ? ''
      : `; ${report.state === 'unknown' ? 'inspection reason' : 'lexical-only reason'} ${report.reason}`;
  if (refresh === undefined) return `${detail}${reason}; last refresh none`;
  const stale = refresh.staleDurationMilliseconds === undefined ? 'unknown' : `${refresh.staleDurationMilliseconds} ms`;
  return (
    `${detail}${reason}; last refresh ${refresh.kind}, changed ${refresh.changedCount}, ` +
    `copied chunks ${refresh.copiedChunkCount}, reused chunks ${refresh.reusedChunkCount}, ` +
    `embedded chunks ${refresh.embeddedChunkCount}, build ${refresh.durationMilliseconds} ms, stale ${stale}`
  );
}

export const readRecallVectorStatusDetails = Effect.fn('lifecycle.recallVectorStatusDetails')(function* (
  config: RuntimeConfig,
  manifest: LocalModelManifest,
  lexical: RecallIndexStatus,
  vector: VectorIndexStatus,
) {
  const report: VectorIndexReadReport =
    lexical.ready && lexical.generation !== undefined
      ? yield* readVectorIndexReport(config, manifest, {...lexical, generation: lexical.generation}, vector)
      : {
          state: lexicalRefreshDisposition(lexical) === 'refreshable' ? 'refreshable' : 'structurally-unavailable',
          reason: 'lexical index unavailable',
        };
  const refresh = yield* readLastRecallVectorRefresh(config.agentContextHome, manifest);
  return {state: report.state, detail: formatRecallVectorStatusDetails(report, refresh)};
});

function vectorRecallIndexCheck(
  config: RuntimeConfig,
  lexicalStatus: RecallIndexStatus,
  lexicalCatchUp: RecallLexicalCatchUp,
) {
  return Effect.gen(function* () {
    const selection = yield* readModelSelection(config.agentContextHome);
    const modelId = selectedEmbeddingModelId(selection, 'recall');
    if (!modelId) {
      const detail =
        lexicalStatus.ready && lexicalStatus.generation
          ? 'unavailable until the core embedding model is installed; run `threadnote repair`; lexical recall available'
          : 'unavailable until the lexical recall index is ready; run `threadnote repair`';
      return {
        detail: `${detail}\n  ${formatRecallVectorStatusDetails({state: 'structurally-unavailable', reason: 'no embedding model selected'})}`,
        name: 'vector recall index',
        status: 'warn' as const,
      };
    }
    const usable = yield* usableEmbeddingModel(config, modelId);
    if (usable === undefined) {
      return {
        detail: `unavailable until the selected embedding model ${modelId} is installed; run \`threadnote repair\`; lexical recall available\n  ${formatRecallVectorStatusDetails({state: 'structurally-unavailable', reason: 'embedding model unusable'})}`,
        name: 'vector recall index',
        status: 'warn' as const,
      };
    }
    const manifest = usable.manifest;
    const status = yield* vectorIndexStatus(config.agentContextHome, manifest);
    const read = yield* readRecallVectorStatusDetails(config, manifest, lexicalStatus, status);
    // Keep the primary check line stable for the development installer's failure classifier.
    const check = (detail: string, severity: DoctorCheck['status'], nextStep = ''): DoctorCheck => ({
      detail: `${detail}\n  ${read.detail}${nextStep}`,
      name: 'vector recall index',
      status: severity,
    });
    if (!lexicalStatus.ready && lexicalCatchUp === 'queued')
      return check(`${manifest.id}; waits for the queued lexical catch-up`, 'warn');
    if (!lexicalStatus.ready || !lexicalStatus.generation)
      return check('unavailable until the lexical recall index is ready', 'fail', '; run `threadnote repair`');
    if (read.state === 'current')
      return check(`${status.chunkCount} chunk(s); ${manifest.id}; generation ${status.generation ?? 'unknown'}`, 'ok');
    if (read.state === 'unknown') return check(`${manifest.id}; run \`threadnote doctor\` again`, 'warn');
    if (read.state === 'compaction') return check(`${manifest.id}; lexical recall available during compaction`, 'warn');
    const demand = yield* readRecallEmbeddingDemand(config).pipe(Effect.option);
    const queued = Option.isSome(demand) && demand.value?.desired !== undefined;
    if (queued && read.state !== 'structurally-unavailable') {
      const observed = yield* recallEmbeddingObservedState(config, recallEmbeddingModelIdentity(manifest));
      const control = yield* recallEmbeddingWorkerControlState(config.agentContextHome);
      if (control.state === 'legacy-owner' || control.state === 'unavailable')
        return check(
          `${manifest.id}; ${control.state === 'legacy-owner' ? 'blocked by a legacy or unverified worker; wait for its owner to release it, restart the compatible runtime, then run `threadnote doctor` again' : 'worker control unavailable; run `threadnote repair`'}; lexical recall available`,
          'fail',
        );
      const detail =
        observed.state === 'running'
          ? 'background embeddings running'
          : observed.state === 'preparing'
            ? 'background embeddings preparing'
            : observed.state === 'deferred-cpu'
              ? 'deferred until spare CPU capacity'
              : observed.state === 'deferred-foreground'
                ? 'deferred until a safe background capacity slot'
                : observed.state === 'blocked' || observed.state === 'corrupt'
                  ? `${observed.state}: ${observed.reason ?? 'inspect embedding demand'}; run \`threadnote repair\``
                  : 'queued for a safe background capacity slot';
      return check(
        `${manifest.id}; ${detail}; lexical recall available`,
        observed.state === 'blocked' || observed.state === 'corrupt' ? 'fail' : 'warn',
      );
    }
    if (read.state === 'serving-older')
      return check(`${manifest.id}; semantic recall serves an older generation`, 'warn');
    if (status.ready)
      return check(`${manifest.id}; stale; canonical documents changed; run \`threadnote repair\``, 'fail');
    return check(`${manifest.id}; ${status.reason ?? 'not built'}; run \`threadnote index rebuild\``, 'fail');
  });
}

function layoutReceiptCheck(fs: FileSystem.FileSystem, path: Path.Path, home: string) {
  return Effect.gen(function* () {
    const receiptPath = path.join(home, LAYOUT_RECEIPT);
    if (!(yield* fs.exists(receiptPath))) {
      return {
        detail: 'missing; run `threadnote install`',
        name: 'storage layout',
        status: 'warn',
      } satisfies DoctorCheck;
    }
    const raw = yield* fs.readFileString(receiptPath);
    const parsed = Result.try(() => JSON.parse(raw) as unknown);
    return Result.isSuccess(parsed) && isThreadnoteStorageLayoutReceipt(parsed.success)
      ? ({
          detail: `version ${THREADNOTE_STORAGE_LAYOUT_VERSION}`,
          name: 'storage layout',
          status: 'ok',
        } satisfies DoctorCheck)
      : ({
          detail: 'invalid or unsupported receipt; run `threadnote repair`',
          name: 'storage layout',
          status: 'fail',
        } satisfies DoctorCheck);
  });
}

function writeLayoutReceipt(fs: FileSystem.FileSystem, path: Path.Path, home: string) {
  return Effect.gen(function* () {
    const system = yield* SystemInfo;
    const target = path.join(home, LAYOUT_RECEIPT);
    const temporary = path.join(home, `.${LAYOUT_RECEIPT}.${system.processId}.tmp`);
    yield* fs.writeFileString(
      temporary,
      `${JSON.stringify({createdBy: 'threadnote', version: THREADNOTE_STORAGE_LAYOUT_VERSION}, undefined, 2)}\n`,
      {mode: 0o600},
    );
    yield* fs.rename(temporary, target);
  });
}

function eraseThreadnoteHome(home: string, dryRun: boolean) {
  return Effect.gen(function* () {
    const ownedHome = yield* assertSafeThreadnoteHomeForErase(home);
    if (dryRun) {
      yield* Console.log(`Would erase Threadnote home: ${ownedHome}`);
      return;
    }
    const fs = yield* FileSystem.FileSystem;
    yield* fs.remove(ownedHome, {recursive: true});
    yield* Console.log(`Erased Threadnote home: ${ownedHome}`);
  });
}
