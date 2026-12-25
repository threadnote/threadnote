import {SecureRandom} from 'effect/crypto';
import {RECALL_CATCHING_UP_EXIT_CODE} from '../repair_status.js';
import {pipe as EffectArrayPipe} from 'effect';
import {Array as EffectArray, Option as EffectOption} from 'effect';
import {Clock, Console, DateTime, Effect, FileSystem, Path, Result, Schema} from 'effect';
import {
  heading,
  info as infoText,
  keyValue,
  promptForConfirmation,
  success,
  warning,
  withSpinnerEffect,
} from '../cli_ui.js';
import {doctorCommand, failForMovedHome, movedHomeProblem} from '../dev_skills/registry.js';
import {queueAutomaticModelSetup} from '../models/setup_lifecycle.js';
import {installCommandShim} from '../command-shim.js';
import {extractGzipTar} from '../effect/archive.js';
import {runCommandEffect, runStreamingCommandEffect} from '@threadnote/platform/command';
import {maybeRunEffect} from '../effect/command-presentation.js';
import {applicationError, fromSync} from '@threadnote/platform/errors';
import {syncDirectoryBestEffort, syncWritableFile} from '@threadnote/platform/file/durability';
import {withExclusiveFileLock} from '@threadnote/platform/file/lock';
import {attachAnonymousTelemetryError} from '../telemetry/diagnostic.js';
import {writeFinalCliOutput} from '../effect/cli/output.js';
import {getJsonEffect, HttpService} from '@threadnote/platform/http';
import {sha256FileHex} from '@threadnote/platform/digest';
import {runtimeLinuxLibc, SystemInfo, type SystemInfoShape} from '@threadnote/platform/system';
import {ensurePrivateHome} from '../home_privacy.js';
import {
  activeInstalledVersion,
  activateStandaloneRelease,
  executingInstalledRelease,
  installationRoot,
  promoteStandaloneReleaseDirectory,
  pruneStandaloneReleases,
  type StandalonePromotionFaultInjection,
  withStandaloneInstallationLock,
} from '../installations.js';
import {hasLegacyLifecycleHandoffCandidates, hasProjectNameMigrationCandidates} from '../memory/index.js';
import {isLegacyHomeMigrationPending, isThreadnoteHomeMigrationPending} from '../migration/home.js';
import {hasHandoffBacklog, planHandoffRetirement} from '../memory/handoff_retirement.js';
import {
  hasUnmigratedWorkflowRecords,
  migrateWorkflowRecords,
  returnWorkflowRecords,
} from '../migration/workflow_records.js';
import {whatsNewLinesForVersion} from './notes.js';
import {
  GITHUB_RELEASES_URL,
  githubReleaseHeaders,
  isOfficialGitHubReleasesUrl,
  type ReleaseAuthenticationOptions,
} from './github_auth.js';
import {redactSensitiveText} from '@threadnote/platform/scrubber';
import {sendSystemNotification} from '../system_notification.js';
import {readTelemetryConsentRenewal} from '../telemetry/config.js';
import type {JsonObject} from '@threadnote/platform/json';
import type {PostUpdateOptions, UpdateOptions} from '../types.js';
import {getInvocationCwd} from '@threadnote/platform/paths';
import {codeGraphEnabled, type RuntimeConfig} from '@threadnote/workspace/config';
import {codeGraphDataBytes} from '../code_graph/commands/purge_all.js';
import {formatBytes} from '../code_graph/materialization_output.js';
import {CODE_GRAPH_DATABASE_FILE, codeGraphRepositoriesRoot} from '@threadnote/graph/layout';
import {isAutomaticUpdateRunning} from './auto_update.js';
import {selectUpdateChannel, type UpdateChannel} from './channel.js';
import {isDevelopmentBuildVersion} from './version/compare.js';
import {isStandaloneThreadnoteBuild} from '@threadnote/workspace/runtime-version';
import {
  compareVersions,
  ensureDirectory,
  currentPackageVersion,
  isJsonObject,
  readFileIfExists,
  formatShellCommand,
} from '../utils.js';
import {errorMessage} from '@threadnote/platform/errors';
import {toolRoot} from '@threadnote/workspace/installation';
import {prepareReleaseDevSkills, refreshReleaseDevSkills} from './dev_skills_update.js';
import {reconcileActivatedCodexMcp} from '../mcp/codex_broker_activation.js';
import {repairRegisteredAgentAdapters} from '../agent_integration/adapter_actions.js';
import {readAgentIntegrationRegistry, repairableAgentClients} from '../agent_integration/registry.js';
import * as EffectRecord from 'effect/Record';
import * as EffectString from 'effect/String';
import * as Effect2 from 'effect';

class UpdateOperationError extends Schema.TaggedError<UpdateOperationError, {readonly brand: unique symbol}>()(
  'UpdateOperationError',
  {
    cause: Schema.optionalKey(Schema.Defect()),
    message: Schema.String,
  },
) {}

/** The release is active, but a step after the activation failed. The next update tries again. */
export class ReleaseSetupUnfinished extends Schema.TaggedError<
  ReleaseSetupUnfinished,
  {readonly brand: unique symbol}
>()('ReleaseSetupUnfinished', {
  cause: Schema.optionalKey(Schema.Defect()),
  message: Schema.String,
}) {}

/** An update cannot start from an older version. */
const OLDEST_UPDATABLE_VERSION = '4.0.0';
const THREADNOTE_COMMAND = 'threadnote';
const DEFAULT_RELEASE_SOURCE = GITHUB_RELEASES_URL;
const ALLOW_UNTRUSTED_SOURCE_ENV = 'THREADNOTE_ALLOW_UNTRUSTED_RELEASE_SOURCE';
const RELEASE_SOURCE_ENV = 'THREADNOTE_RELEASE_SOURCE';
const UPDATE_CHECK_TTL_MS = 24 * 60 * 60 * 1000;
const POST_UPDATE_MIGRATIONS_FILE = 'post-update-migrations.json';
const POST_UPDATE_STATE_FILE = 'post-update-state.json';
const POST_UPDATE_LOCK_OPTIONS = {
  heartbeatIntervalMilliseconds: 10_000,
  retryIntervalMilliseconds: 100,
  staleAfterMilliseconds: 60_000,
  waitTimeoutMilliseconds: 10 * 60_000,
} as const;
const WORKFLOW_RECORDS_MOVED_IN = '6.0.0';
const CODE_GRAPH_OFF_NOTICE_ID = 'code-graph-off-notice-v1';
const MOVED_HOME_NOTICE_ID = 'moved-home-notice-v1';
export const STREAMING_SUBCOMMAND_FAILURE_DETAIL_LIMIT = 2_000;

interface UpdateInfo {
  readonly channel: UpdateChannel;
  readonly currentVersion: string;
  readonly installedVersion: string | undefined;
  readonly isChannelSwitch: boolean;
  readonly isUpdateAvailable: boolean;
  readonly isVersionUpgrade: boolean;
  readonly latestVersion: string | undefined;
  readonly source: string;
  readonly usedCache: boolean;
}

interface UpdateCache {
  readonly channel: UpdateChannel;
  readonly checkedAt: string;
  readonly latestVersion: string;
  readonly source: string;
  readonly version: 2;
}

interface ReleaseAsset {
  readonly name: string;
  readonly url: string;
}

interface AvailableRelease {
  readonly assets: readonly ReleaseAsset[];
  readonly immutable: true;
  readonly prerelease: boolean;
  readonly version: string;
}

interface PostUpdateMigration {
  readonly appliesToPrereleases?: boolean;
  readonly commandArgs: readonly string[];
  readonly description: readonly string[];
  readonly id: string;
  readonly instructions: readonly string[];
  readonly introducedIn: string;
  readonly markHandledWhenSkipped?: boolean;
  readonly requiresExplicitTelemetryConsent?: boolean;
  readonly requiresLegacyHandoffs?: boolean;
  readonly requiresLegacyHomeMigration?: boolean;
  readonly requiresPendingHomeMigration?: boolean;
  readonly requiresProjectNameConsolidation?: boolean;
  readonly requiresTelemetryConsentRenewal?: boolean;
  readonly requiresUnmigratedWorkflowRecords?: boolean;
  readonly requiresHandoffBacklog?: boolean;
  readonly title: string;
}

interface PostUpdateState {
  /** The last version whose setup ran to its end. An update that stops after activation leaves an earlier value. */
  readonly completedVersion?: string;
  readonly handledMigrationIds: readonly string[];
}

interface PostUpdateMigrationRunOptions {
  readonly dryRun: boolean;
  readonly fromVersion: string;
  readonly interactive: boolean;
  readonly markHandled: boolean;
  readonly repairFallback?: boolean;
  readonly toVersion: string;
  readonly yes: boolean;
}

export function maybeNotifyUpdate(config: RuntimeConfig, options: {readonly dryRun?: boolean} = {}) {
  return Effect.gen(function* () {
    const system = yield* SystemInfo;
    if (isUpdateNotificationDisabled(system.environment())) {
      return;
    }
    const packageVersion = yield* currentPackageVersion();
    if (isDevelopmentBuildVersion(packageVersion)) {
      return;
    }
    const source = yield* fromSync('resolve release source', () =>
      resolveReleaseSource(undefined, false, system.environment()),
    );
    let info = yield* getUpdateInfo(config, {
      allowCacheWrite: options.dryRun !== true,
      preferFresh: false,
      preferInstalledVersion: false,
      source,
      requestedChannel: undefined,
    });
    if (info.isUpdateAvailable && info.usedCache) {
      info = yield* getUpdateInfo(config, {
        allowCacheWrite: options.dryRun !== true,
        preferFresh: true,
        preferInstalledVersion: false,
        source,
        requestedChannel: undefined,
      });
    }
    if (info.isUpdateAvailable) {
      yield* Console.log('');
      yield* Console.log(warning(`Update available: threadnote ${info.currentVersion} -> ${info.latestVersion}`));
      yield* Console.log(`Run: ${infoText('threadnote update')}`);
    }
  }).pipe(Effect.ignore);
}

export const runUpdate = Effect.fn('runUpdate')(function* (config: RuntimeConfig, options: UpdateOptions) {
  const system = yield* SystemInfo;
  const requestedChannel = yield* fromSync('select update channel', () => requestedUpdateChannel(options));
  const source = yield* fromSync('resolve release source', () =>
    resolveReleaseSource(options.source, options.allowUntrustedSource, system.environment()),
  );
  const info = yield* withSpinnerEffect(
    'Checking GitHub for the latest standalone Threadnote release',
    getUpdateInfo(config, {
      allowCacheWrite: options.dryRun !== true && options.check !== true,
      preferFresh: true,
      preferInstalledVersion: true,
      source,
      requestedChannel,
    }),
  );

  if (options.check === true && options.json === true) {
    if (requiresFreshStandaloneInstall(info.currentVersion)) {
      return yield* UpdateOperationError.make({
        message:
          'Threadnote 3 cannot update across the standalone-runtime boundary. Install Threadnote 4 fresh from the GitHub release installer.',
      });
    }
    yield* writeFinalCliOutput(
      JSON.stringify({
        channel: info.channel,
        currentVersion: info.currentVersion,
        isChannelSwitch: info.isChannelSwitch,
        isUpdateAvailable: info.isUpdateAvailable,
        isVersionUpgrade: info.isVersionUpgrade,
        latestVersion: info.latestVersion ?? null,
        requestedChannel: requestedChannel ?? null,
        source: info.source,
        type: 'threadnote-update-check',
        workflowCompatibility: 'unchecked',
        usedCache: info.usedCache,
        version: 1,
      }),
    );
    return;
  }

  yield* Console.log(keyValue('Current version', infoText(info.currentVersion)));
  yield* Console.log(
    keyValue(
      latestUpdateVersionLabel(info.channel),
      info.latestVersion ? infoText(info.latestVersion) : warning('not published'),
    ),
  );
  yield* Console.log(keyValue('Release source', info.source));
  if (requiresFreshStandaloneInstall(info.currentVersion)) {
    return yield* UpdateOperationError.make({
      message:
        'Threadnote 3 cannot update across the standalone-runtime boundary. Install Threadnote 4 fresh from the GitHub release installer.',
    });
  }

  if (info.latestVersion === undefined) {
    yield* Console.log('No release is currently published for the selected channel.');
    return;
  }
  const latestVersion = info.latestVersion;

  if (options.check === true) {
    if (info.isUpdateAvailable) {
      const command =
        requestedChannel === 'beta'
          ? 'threadnote update --beta'
          : requestedChannel === 'latest'
            ? 'threadnote update --stable'
            : 'threadnote update';
      yield* Console.log(warning(`${info.isChannelSwitch ? 'Channel switch' : 'Update'} available. Run: ${command}`));
      if (info.isVersionUpgrade) yield* printWhatsNew(latestVersion, info.channel, false);
    } else {
      yield* Console.log(
        compareVersions(info.currentVersion, latestVersion) > 0
          ? warning(`Current version is newer than the published ${info.channel} release.`)
          : success('Threadnote is up to date.'),
      );
    }
    return;
  }

  if (options.automatic === true) {
    // An automatic update cannot show the steps, so it goes on. The repair of a copy would connect the agents of the
    // original home to the copy.
    if ((yield* movedHomeProblem(config))?.copied === true) options = {...options, repair: false};
    // Post-update sends this too, but it does not run when the release of a copy is already active.
    yield* showMovedHomeNotice(config);
  } else yield* failForMovedHome(config, 'update');
  const shouldRepair = options.repair !== false;
  const dryRun = options.dryRun === true;
  if (!info.isUpdateAvailable && options.force !== true) {
    const current =
      info.installedVersion === undefined
        ? {executable: system.executablePath, refresh: undefined, release: undefined, committedVersion: undefined}
        : yield* withStandaloneInstallationLock(
            Effect.gen(function* () {
              const path = yield* Path.Path;
              const mutationInstalledVersion = (yield* activeInstalledVersion()) ?? info.installedVersion!;
              const activeReleaseRoot = path.join(installationRoot(path, system), 'versions', mutationInstalledVersion);
              yield* installCommandShim(dryRun, activeReleaseRoot, config.agentContextHome);
              return {
                executable: path.join(activeReleaseRoot, system.platform === 'win32' ? 'threadnote.exe' : 'threadnote'),
                committedVersion:
                  !dryRun && (yield* activeInstalledVersion()) === mutationInstalledVersion
                    ? mutationInstalledVersion
                    : undefined,
                release: {releaseRoot: activeReleaseRoot, version: mutationInstalledVersion},
                refresh:
                  options.dryRun === true
                    ? undefined
                    : yield* prepareReleaseDevSkills(config, activeReleaseRoot, mutationInstalledVersion),
              };
            }),
            options.dryRun === true,
          );
    if (shouldRepair && current.committedVersion !== undefined) {
      yield* reconcileActivatedCodexMcp(config, current.committedVersion);
    }
    const workflowResult = current.refresh
      ? yield* Effect.result(refreshReleaseDevSkills(config, current.refresh))
      : undefined;
    yield* queueAutomaticModelSetup(config.agentContextHome, {...options, executable: current.executable});
    const completedVersion = current.release && (yield* readPostUpdateState(config)).completedVersion;
    if (current.release !== undefined && completedVersion !== current.release.version) {
      const {version} = current.release;
      if (shouldRepair) {
        // An older Threadnote writes no record, and a failed step removes it. Thus a missing record proves no failure.
        const hasRecord = completedVersion !== undefined;
        yield* Console.log(
          dryRun
            ? `Would ${hasRecord ? 'finish' : 'check'} the setup of Threadnote ${version}.`
            : hasRecord
              ? `The setup of Threadnote ${version} is not complete. Threadnote completes it now.`
              : `Threadnote checks the setup of version ${version}. This version has no setup record.`,
        );
        yield* finishActivatedRelease(config, options, {
          ...current.release,
          executable: current.executable,
          fromVersion: completedVersion ?? OLDEST_UPDATABLE_VERSION,
        });
        if (!dryRun && (workflowResult === undefined || Result.isSuccess(workflowResult))) {
          yield* Console.log(success(`The setup of Threadnote ${version} is complete. Restart your agents.`));
          yield* printWhatsNew(version, info.channel, true);
        }
      } else {
        yield* Console.log(
          warning(
            `Threadnote did not check the setup of version ${version} (--no-repair). To check it, run: threadnote repair`,
          ),
        );
      }
    }
    if (workflowResult !== undefined && Result.isFailure(workflowResult)) return yield* workflowResult.failure;
    yield* Console.log(success('Threadnote is up to date.'));
    yield* Console.log(
      shouldRepair
        ? 'Managed launchers are current. If an MCP host still uses the legacy direct server command, run `threadnote repair`, then restart that host once.'
        : 'Managed launchers are current. MCP host configurations were not refreshed (--no-repair).',
    );
    return;
  }

  if (!isUpdateTargetAllowed(info.currentVersion, latestVersion, requestedChannel)) {
    return yield* updateDowngradeError(info.currentVersion, latestVersion);
  }

  const mutation = yield* withStandaloneInstallationLock(
    Effect.gen(function* () {
      const lockedInstalledVersion = yield* activeInstalledVersion();
      const currentVersion = lockedInstalledVersion ?? info.currentVersion;
      if (!isUpdateTargetAllowed(currentVersion, latestVersion, requestedChannel)) {
        return yield* updateDowngradeError(currentVersion, latestVersion);
      }
      const installed = yield* installStandaloneRelease({
        config,
        dryRun,
        force: options.force === true,
        source,
        version: latestVersion,
      });
      // The current version reads the records from both folders, so a later failure leaves a working installation.
      if (compareVersions(stableVersionCore(latestVersion), WORKFLOW_RECORDS_MOVED_IN) < 0)
        yield* returnWorkflowRecords(config, {dryRun, version: latestVersion});
      yield* installCommandShim(dryRun, installed.releaseRoot, config.agentContextHome);
      yield* activateStandaloneRelease(installed.releaseRoot, dryRun);
      const committedVersion =
        !dryRun && (yield* activeInstalledVersion()) === latestVersion ? latestVersion : undefined;
      return {currentVersion, committedVersion, ...installed};
    }),
    dryRun,
  );
  const {currentVersion: effectiveCurrentVersion, releaseRoot} = mutation;
  if (shouldRepair && mutation.committedVersion !== undefined) {
    yield* reconcileActivatedCodexMcp(config, mutation.committedVersion);
  }
  // Independent of optional integration repair and migration prompts. A partial
  // refresh remains durable while the other maintenance stages still run.
  const workflowResult = mutation.refresh
    ? yield* Effect.result(refreshReleaseDevSkills(config, mutation.refresh))
    : undefined;
  const path = yield* Path.Path;
  const threadnoteCommand = path.join(releaseRoot, system.platform === 'win32' ? 'threadnote.exe' : 'threadnote');
  yield* queueAutomaticModelSetup(config.agentContextHome, {...options, executable: threadnoteCommand});
  yield* finishActivatedRelease(config, options, {
    executable: threadnoteCommand,
    fromVersion: effectiveCurrentVersion,
    releaseRoot,
    version: latestVersion,
  });
  if (workflowResult !== undefined && Result.isFailure(workflowResult)) {
    return yield* workflowResult.failure;
  }
  yield* Console.log(
    shouldRepair
      ? 'Update complete. Active MCP calls can finish on their existing connection. Restart hosts whose configuration changed to establish a new connection.'
      : 'Update complete. Active MCP calls can finish on their existing connection. Hosts still using the legacy direct server command must run `threadnote repair` and restart once.',
  );
  if (info.isVersionUpgrade) yield* printWhatsNew(latestVersion, info.channel, !dryRun);
}, Effect.asVoid);

/** The steps after activation: post-update actions, local repair, and removal of old releases. */
const finishActivatedRelease = Effect.fn('update.finishActivatedRelease')(
  function* (
    config: RuntimeConfig,
    options: UpdateOptions,
    release: {
      readonly executable: string;
      readonly fromVersion: string;
      readonly releaseRoot: string;
      readonly version: string;
    },
  ) {
    const dryRun = options.dryRun === true;
    const shouldRepair = options.repair !== false;
    const postUpdateArgs = [
      'post-update',
      '--from-version',
      release.fromVersion,
      '--to-version',
      release.version,
      ...(options.yes === true ? ['--yes'] : []),
    ];
    // The child announces only when it finds evidence-backed work. Keeping the
    // wrapper quiet prevents fresh installs from looking as if a migration was
    // offered when the post-update command intentionally produced no output.
    const postUpdateResult =
      options.postUpdate === false
        ? undefined
        : yield* Effect.result(runStreamingSubcommand(dryRun, release.executable, postUpdateArgs, false));
    if (options.postUpdate === false) {
      yield* Console.log('Skipping post-update migration prompts because --no-post-update was provided.');
    } else if (postUpdateResult !== undefined && Result.isFailure(postUpdateResult) && shouldRepair) {
      // Promotion already succeeded. Keep going so MCP/hooks still get repaired
      // even when the new binary's post-update child exits non-zero.
      yield* Console.error(
        warning(
          `Post-update did not finish. Continuing with local setup repair. ${errorMessage(postUpdateResult.failure)}`,
        ),
      );
    }
    if (shouldRepair) {
      yield* Console.log('');
      yield* Console.log('Repairing local Threadnote setup after standalone update.');
      yield* runReleaseRepair(config, release.executable, dryRun);
    } else {
      yield* Console.log(
        'Skipping local integration repair because --no-repair was provided. MCP host configurations were not refreshed.',
      );
    }
    yield* withStandaloneInstallationLock(
      pruneStandaloneReleases(release.releaseRoot, dryRun, config.agentContextHome),
      dryRun,
    );
    if (postUpdateResult !== undefined && Result.isFailure(postUpdateResult)) {
      return yield* postUpdateResult.failure;
    }
  },
  (effect, config, options, {version}) =>
    options.dryRun === true
      ? effect
      : effect.pipe(
          Effect.onError(() => forgetCompletedSetup(config, version)),
          Effect.mapError(cause =>
            attachAnonymousTelemetryError(
              ReleaseSetupUnfinished.make({
                cause,
                message: `Threadnote ${version} is active, but its setup did not finish: ${errorMessage(cause)}\nTo check the setup, run: threadnote doctor. To try again, run: threadnote update.`,
              }),
              cause,
            ),
          ),
        ),
);

const runReleaseRepair = Effect.fn('update.runReleaseRepair')(function* (
  config: RuntimeConfig,
  executable: string,
  dryRun: boolean,
) {
  const registry = yield* readAgentIntegrationRegistry(config).pipe(Effect.result);
  const codex = registry._tag === 'Success' ? registry.success?.hosts.codex?.mcp : undefined;
  const localCodex =
    codex !== undefined &&
    !codex.external &&
    codex.transport === undefined &&
    (codex.artifactProfile === undefined || codex.artifactProfile === 'default');
  if (registry._tag === 'Failure' || localCodex) {
    // An eligible target may predate receipt-owned Codex repair. Its old
    // remove/add path can erase the release marker and other user options.
    const legacyClients =
      registry._tag === 'Success'
        ? EffectArray.filter(repairableAgentClients(registry.success), client => client !== 'codex')
        : [];
    yield* runStreamingSubcommand(
      dryRun,
      executable,
      ['repair', '--no-post-update', '--mcp', EffectArray.join(legacyClients, ',') || 'none'],
      true,
      repairExitCodes,
    );
    // An explicit legacy-client list bypasses the child’s registered adapter
    // pass. Keep that work here while the old child repairs core state.
    yield* repairRegisteredAgentAdapters(config, dryRun, {skipCodexMcp: true});
  } else {
    yield* runStreamingSubcommand(dryRun, executable, ['repair', '--no-post-update'], true, repairExitCodes);
  }
});

/** A repair that leaves recall catching up with concurrent writes has still repaired the release. */
const repairExitCodes = [0, RECALL_CATCHING_UP_EXIT_CODE] as const;

function updateDowngradeError(currentVersion: string, targetVersion: string): UpdateOperationError {
  return UpdateOperationError.make({
    message: `Refusing to downgrade Threadnote ${currentVersion} to ${targetVersion}. --force does not permit version downgrades; only an explicit beta-to-stable channel switch with --stable may install an older version.`,
  });
}

const installStandaloneRelease = Effect.fn('update.installStandaloneRelease')(function* (options: {
  readonly config: RuntimeConfig;
  readonly dryRun: boolean;
  readonly force: boolean;
  readonly source: string;
  readonly version: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const system = yield* SystemInfo;
  const releaseRoot = path.join(installationRoot(path, system), 'versions', options.version);
  const artifactName = releaseArtifactName(system);
  const releases = yield* fetchAvailableReleases(options.source, {allowCredentialCommand: !options.dryRun});
  const release = EffectOption.getOrUndefined(
    EffectArray.findFirst(releases, candidate => compareVersions(candidate.version, options.version) === 0),
  );
  if (!release) {
    return yield* UpdateOperationError.make({message: `GitHub release ${options.version} is no longer available.`});
  }
  const archiveAsset = EffectOption.getOrUndefined(
    EffectArray.findFirst(release.assets, asset => asset.name === artifactName),
  );
  const checksumAsset = EffectOption.getOrUndefined(
    EffectArray.findFirst(release.assets, asset => asset.name === `${artifactName}.sha256`),
  );
  if (!archiveAsset || !checksumAsset) {
    return yield* UpdateOperationError.make({
      message: `Release ${options.version} does not publish ${artifactName} and ${artifactName}.sha256 for this platform.`,
    });
  }
  if (options.dryRun) {
    yield* Console.log(`Would download verified release artifact: ${archiveAsset.url}`);
    yield* Console.log(`Would install standalone Threadnote to: ${releaseRoot}`);
    yield* Console.log('Workflow compatibility is unchecked until the verified candidate is available during update.');
    return {releaseRoot, refresh: undefined};
  }

  yield* fs.makeDirectory(path.dirname(releaseRoot), {recursive: true, mode: 0o700});
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const temporaryRoot = yield* fs.makeTempDirectoryScoped({
        directory: path.dirname(releaseRoot),
        prefix: '.threadnote-update-',
      });
      const archivePath = path.join(temporaryRoot, artifactName);
      const extractedRoot = path.join(temporaryRoot, 'release');
      const http = yield* HttpService;
      yield* Console.log(`Downloading ${artifactName}`);
      yield* http.downloadToFile(archiveAsset.url, archivePath, {
        headers: releaseRequestHeaders(),
        timeoutMs: 10 * 60_000,
      });
      const checksumResponse = yield* http.getText(checksumAsset.url, {
        headers: releaseRequestHeaders(),
        timeoutMs: 30_000,
      });
      const expectedChecksum = yield* fromSync('parse release checksum', () =>
        parseReleaseChecksum(checksumResponse.body, artifactName),
      );
      const actualChecksum = yield* sha256FileHex(archivePath);
      if (actualChecksum !== expectedChecksum) {
        return yield* UpdateOperationError.make({
          message: `Checksum mismatch for ${artifactName}: expected ${expectedChecksum}, got ${actualChecksum}.`,
        });
      }
      yield* extractGzipTar(archivePath, extractedRoot);
      yield* validateExtractedRelease(fs, path, extractedRoot, options.version, system.platform);
      yield* verifyOfficialPlatformSignature(fs, path, extractedRoot, options.source, system);
      const refresh = yield* prepareReleaseDevSkills(options.config, releaseRoot, options.version, extractedRoot);
      yield* promoteReleaseDirectory(fs, path, extractedRoot, releaseRoot, options.force, system.processId);
      yield* Console.log(`Installed standalone Threadnote ${options.version}: ${releaseRoot}`);
      return {releaseRoot, refresh};
    }),
  );
});

export const verifyOfficialPlatformSignature = Effect.fn('update.verifyOfficialPlatformSignature')(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  releaseRoot: string,
  source: string,
  system: SystemInfoShape,
) {
  if (!isOfficialGitHubReleasesUrl(source) || system.platform === 'linux') return;
  const executable = path.join(releaseRoot, system.platform === 'win32' ? 'threadnote.exe' : 'threadnote');
  if (system.platform === 'darwin') {
    for (const file of yield* findFilesRecursively(fs, path, path.join(releaseRoot, 'runtime'))) {
      const type = yield* runCommandEffect('file', ['--brief', file]);
      if (!Effect2.pipe(type.stdout, EffectString.includes('Mach-O'))) continue;
      yield* runCommandEffect('codesign', ['--verify', '--strict', '--verbose=2', file]).pipe(
        Effect.mapError(cause =>
          UpdateOperationError.make({cause, message: `Release signature validation failed for ${file}.`}),
        ),
      );
    }
    yield* runCommandEffect('codesign', ['--verify', '--strict', '--verbose=2', executable]).pipe(
      Effect.mapError(cause =>
        UpdateOperationError.make({cause, message: `Release signature validation failed for ${executable}.`}),
      ),
    );
    return;
  }
  const metadataContent = yield* fs
    .readFileString(path.join(releaseRoot, 'release.json'))
    .pipe(
      Effect.mapError(cause => UpdateOperationError.make({cause, message: 'Release signature policy is invalid.'})),
    );
  const metadata = yield* Effect.try({
    try: () => JSON.parse(metadataContent) as unknown,
    catch: cause => UpdateOperationError.make({cause, message: 'Release signature policy is invalid.'}),
  });
  if (!isJsonObject(metadata) || metadata.codeSignature !== 'unsigned') {
    return yield* UpdateOperationError.make({message: 'Release signature policy is invalid for Windows.'});
  }
  yield* Console.log(
    warning('This Windows release is unsigned. Its immutable GitHub release and SHA-256 checksum were verified.'),
  );
});

const findFilesRecursively = Effect.fn('update.findFilesRecursively')(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  root: string,
) {
  if (!(yield* fs.exists(root))) return [] as readonly string[];
  const files: string[] = [];
  const pending = [root];
  while (pending.length > 0) {
    const directory = pending.pop();
    if (!directory) continue;
    for (const name of yield* fs.readDirectory(directory)) {
      const entry = path.join(directory, name);
      const info = yield* fs.stat(entry);
      if (info.type === 'Directory') pending.push(entry);
      else if (info.type === 'File') files.push(entry);
    }
  }
  return files.sort();
});

export function releaseArtifactName(system: Pick<SystemInfoShape, 'architecture' | 'platform' | 'libc'>): string {
  const platform = system.platform === 'win32' ? 'windows' : system.platform === 'darwin' ? 'darwin' : system.platform;
  const architecture = system.architecture === 'aarch64' ? 'arm64' : system.architecture;
  if (!['darwin', 'linux', 'windows'].includes(platform) || !['arm64', 'x64'].includes(architecture)) {
    throw UpdateOperationError.make({
      message: `No standalone Threadnote artifact is available for ${platform}-${architecture}.`,
    });
  }
  const hostLibc = platform === 'linux' ? (system.libc?.() ?? runtimeLinuxLibc()) : undefined;
  if (platform === 'linux' && hostLibc === undefined)
    throw UpdateOperationError.make({message: 'Cannot identify Linux libc for release selection.'});
  const libc = hostLibc === 'musl' ? '-musl' : '';
  return `threadnote-${platform}-${architecture}${libc}.tar.gz`;
}

function releaseRequestHeaders(): Readonly<Record<string, string>> {
  return {
    accept: 'application/octet-stream',
    'user-agent': 'threadnote-cli',
  };
}

export function parseReleaseChecksum(content: string, artifactName: string): string {
  const line = EffectOption.getOrUndefined(
    EffectArray.findFirst(
      EffectArray.map(Effect2.pipe(content, EffectString.split(/\r?\n/)), value =>
        Effect2.pipe(value, EffectString.trim),
      ),
      value => value.length > 0,
    ),
  );
  const parsed = line ? parseReleaseChecksumLine(line) : undefined;
  if (!parsed || (parsed.artifact !== undefined && parsed.artifact !== artifactName)) {
    throw UpdateOperationError.make({message: `Invalid checksum document for ${artifactName}.`});
  }
  return Effect2.pipe(parsed.digest, EffectString.toLowerCase);
}

function parseReleaseChecksumLine(line: string): {readonly artifact?: string; readonly digest: string} | undefined {
  const digest = Effect2.pipe(line, EffectString.slice(0, 64));
  if (
    digest.length !== 64 ||
    EffectArray.some(
      [...digest],
      character => !Effect2.pipe('0123456789abcdefABCDEF', EffectString.includes(character)),
    )
  ) {
    return undefined;
  }
  if (line.length === 64) return {digest};
  const separator = line[64];
  if (separator !== ' ' && separator !== '\t') return undefined;
  let artifact = Effect2.pipe(line, EffectString.slice(64), EffectString.trimStart);
  if (Effect2.pipe(artifact, EffectString.startsWith('*'))) artifact = Effect2.pipe(artifact, EffectString.slice(1));
  return artifact ? {artifact, digest} : undefined;
}

const validateExtractedRelease = Effect.fn('update.validateExtractedRelease')(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  releaseRoot: string,
  version: string,
  platform: NodeJS.Platform,
) {
  const metadataContent = yield* fs.readFileString(path.join(releaseRoot, 'release.json'));
  const metadata = yield* Effect.try({
    try: () => JSON.parse(metadataContent) as unknown,
    catch: cause => UpdateOperationError.make({cause, message: 'Release metadata is invalid.'}),
  });
  const executable = platform === 'win32' ? 'threadnote.exe' : 'threadnote';
  if (
    !isJsonObject(metadata) ||
    metadata.version !== version ||
    metadata.executable !== executable ||
    !isJsonObject(metadata.codeGraphAssets) ||
    metadata.codeGraphAssets.manifest !== 'assets/code-graph/manifest.json' ||
    metadata.codeGraphAssets.version !== 1 ||
    !(yield* fs.exists(path.join(releaseRoot, executable))) ||
    !(yield* fs.exists(path.join(releaseRoot, 'runtime', 'node-llama-cpp.js')))
  ) {
    return yield* UpdateOperationError.make({message: `Release artifact validation failed for Threadnote ${version}.`});
  }
  yield* validateCodeGraphAssets(fs, path, releaseRoot);
  if (platform !== 'win32') {
    yield* fs.chmod(path.join(releaseRoot, executable), 0o755);
  }
});

const validateCodeGraphAssets = Effect.fn('update.validateCodeGraphAssets')(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  releaseRoot: string,
) {
  const manifestPath = path.join(releaseRoot, 'assets', 'code-graph', 'manifest.json');
  const content = yield* fs.readFileString(manifestPath);
  const manifest = yield* Effect.try({
    try: () => JSON.parse(content) as unknown,
    catch: cause => UpdateOperationError.make({cause, message: 'Code graph asset manifest is invalid.'}),
  });
  if (!isJsonObject(manifest) || manifest.version !== 1 || !isJsonObject(manifest.runtime)) {
    return yield* UpdateOperationError.make({message: 'Code graph asset manifest is invalid.'});
  }
  const grammars = isJsonObject(manifest.grammars) ? manifest.grammars : {};
  const expected = [
    {
      id: 'web-tree-sitter',
      metadata: manifest.runtime,
      path: 'runtime/web-tree-sitter.wasm',
      runtime: true,
    },
    ...EffectArray.map(
      EffectRecord.toEntries(grammars).sort(([left], [right]) => Effect2.pipe(left, EffectString.localeCompare(right))),
      ([id, metadata]) => ({id, metadata, runtime: false}),
    ),
  ];
  for (const asset of expected) {
    if (
      !isJsonObject(asset.metadata) ||
      typeof asset.metadata.path !== 'string' ||
      typeof asset.metadata.version !== 'string' ||
      typeof asset.metadata.source !== 'string' ||
      !Effect2.pipe(asset.metadata.source, EffectString.startsWith('https://github.com/')) ||
      typeof asset.metadata.sha256 !== 'string' ||
      !/^[0-9a-f]{64}$/.test(asset.metadata.sha256) ||
      (asset.runtime
        ? asset.metadata.id !== asset.id
        : !Number.isInteger(asset.metadata.abi) || Number(asset.metadata.abi) <= 0)
    ) {
      return yield* UpdateOperationError.make({message: `Code graph asset metadata is invalid for ${asset.id}.`});
    }
    const assetPath = path.join(
      releaseRoot,
      'assets',
      'code-graph',
      ...Effect2.pipe(asset.metadata.path, EffectString.split('/')),
    );
    if (!(yield* fs.exists(assetPath)) || (yield* sha256FileHex(assetPath)) !== asset.metadata.sha256) {
      return yield* UpdateOperationError.make({
        message: `Code graph asset checksum validation failed for ${asset.metadata.path}.`,
      });
    }
    if (!asset.runtime) {
      if (typeof asset.metadata.license !== 'string') {
        return yield* UpdateOperationError.make({
          message: `Code graph asset license metadata is missing for ${asset.id}.`,
        });
      }
      const licensePath = path.join(
        releaseRoot,
        'assets',
        'code-graph',
        ...Effect2.pipe(asset.metadata.license, EffectString.split('/')),
      );
      if (!(yield* fs.exists(licensePath)) || (yield* fs.stat(licensePath)).size <= 0) {
        return yield* UpdateOperationError.make({
          message: `Code graph asset license is missing for ${asset.metadata.license}.`,
        });
      }
      if (typeof asset.metadata.builderLicense === 'string') {
        const builderLicensePath = path.join(
          releaseRoot,
          'assets',
          'code-graph',
          ...Effect2.pipe(asset.metadata.builderLicense, EffectString.split('/')),
        );
        if (!(yield* fs.exists(builderLicensePath)) || (yield* fs.stat(builderLicensePath)).size <= 0) {
          return yield* UpdateOperationError.make({
            message: `Code graph asset builder license is missing for ${asset.metadata.builderLicense}.`,
          });
        }
      }
    }
  }
  const runtimeLicense = path.join(releaseRoot, 'assets', 'code-graph', 'licenses', 'web-tree-sitter.LICENSE');
  if (!(yield* fs.exists(runtimeLicense)) || (yield* fs.stat(runtimeLicense)).size <= 0) {
    return yield* UpdateOperationError.make({
      message: 'Code graph asset license is missing for web-tree-sitter.LICENSE.',
    });
  }
});

export const promoteReleaseDirectory = Effect.fn('update.promoteReleaseDirectory')(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  stagedRoot: string,
  releaseRoot: string,
  force: boolean,
  processId: number,
  faultInjection: StandalonePromotionFaultInjection = {},
) {
  void force;
  yield* promoteStandaloneReleaseDirectory(fs, path, stagedRoot, releaseRoot, processId, faultInjection);
});

function printWhatsNew(version: string, channel: UpdateInfo['channel'], allowCredentialCommand: boolean) {
  return Effect.gen(function* () {
    yield* Console.log('');
    const whatsNew = yield* withSpinnerEffect(
      'Fetching GitHub release notes',
      whatsNewLinesForVersion(version, {
        allowCredentialCommand,
        includePrereleases: channel === 'beta',
      }),
    );
    for (const line of whatsNew) {
      yield* Console.log(line === "What's new:" ? heading(line) : line);
    }
  });
}

export const runPostUpdate = Effect.fn('runPostUpdate')(function* (config: RuntimeConfig, options: PostUpdateOptions) {
  if (!options.fromVersion || !options.toVersion) {
    return yield* applicationError(
      'validate post-update options',
      UpdateOperationError.make({message: 'Provide --from-version and --to-version for post-update.'}),
    );
  }
  const fromVersion = options.fromVersion;
  const toVersion = options.toVersion;
  const system = yield* SystemInfo;
  const interactive = system.stdinIsTTY && system.stdoutIsTTY;
  // Earlier releases could create the data home with the umask default; private semantic storage refuses it. Only
  // existing directories change here, so home migrations still see the layout they inspect. Post-update stays silent
  // for a home without migrations; install reports the same restriction.
  if (options.dryRun !== true) yield* ensurePrivateHome(config, {dryRun: false, create: false});
  yield* runApplicablePostUpdateMigrations(config, {
    dryRun: options.dryRun === true,
    fromVersion,
    interactive,
    markHandled: true,
    toVersion,
    yes: options.yes === true,
  });
  if (options.dryRun === true) return;
  yield* showCodeGraphOffNotice(config);
  yield* showMovedHomeNotice(config);
});

/**
 * Tells a person one time that the graph from an earlier version is off. It prints only to a terminal. An automatic
 * update has no terminal, so it sends a notification. A failure never fails the command, and the next update or installation tries again.
 */
export const showCodeGraphOffNotice = Effect.fn('update.codeGraphOffNotice')(
  function* (config: RuntimeConfig) {
    if (codeGraphEnabled(config) || !(yield* hasCodeGraphIndex(config))) return;
    yield* showNoticeOnce(
      config,
      CODE_GRAPH_OFF_NOTICE_ID,
      Effect.gen(function* () {
        const size = formatBytes(yield* codeGraphDataBytes(config));
        if (yield* isAutomaticUpdateRunning()) {
          const sent = yield* sendSystemNotification({
            body: `Restart your agents. The code graph is off; its old data uses ${size}. To see how to delete it, run: threadnote doctor`,
            title: 'Threadnote code graph is off',
          });
          return sent === 'sent';
        } else {
          // An agent reads output that is no terminal, and agents get no graph wording while the graph is off.
          if (!(yield* SystemInfo).stdoutIsTTY) return false;
          yield* Console.log('');
          yield* Console.log(
            'The code graph is off in Threadnote 6. Restart your agents so that they stop offering graph tools. ' +
              `Your index is kept. It uses ${size}. To delete it: threadnote graph purge --all --apply\n` +
              'To turn the graph on: threadnote graph enable',
          );
          return true;
        }
      }),
    );
  },
  effect => Effect.ignore(effect),
);

/**
 * Tells a person one time that a moved or copied home needs a step. Only an automatic update sends it, because the
 * update by hand and repair show the steps. A copy has the state of its original, so the id has the path of the home.
 */
const showMovedHomeNotice = Effect.fn('update.movedHomeNotice')(
  function* (config: RuntimeConfig) {
    if (!(yield* isAutomaticUpdateRunning()) || (yield* movedHomeProblem(config)) === undefined) return;
    yield* showNoticeOnce(
      config,
      `${MOVED_HOME_NOTICE_ID}:${config.agentContextHome}`,
      sendSystemNotification({
        body: `Your Threadnote home was moved or copied. To see the next step, run: ${doctorCommand((yield* SystemInfo).platform, config.agentContextHome)}`,
        title: 'Threadnote development workflows',
      }).pipe(Effect.map(sent => sent === 'sent')),
    );
  },
  effect => Effect.ignore(effect),
);

/** The notice stays due until `show` returns true. */
const showNoticeOnce = <E, R>(config: RuntimeConfig, id: string, show: Effect.Effect<boolean, E, R>) =>
  withPostUpdateLock(
    config,
    Effect.gen(function* () {
      const state = yield* readPostUpdateState(config);
      if (state.handledMigrationIds.includes(id) || !(yield* show)) return;
      yield* writePostUpdateState(config, {...state, handledMigrationIds: [...state.handledMigrationIds, id].sort()});
    }),
  );

/**
 * Records that the setup of this version is complete. Without the record, the next update finishes the setup. The caller
 * must not hold the post-update lock.
 */
export const recordCompletedSetup = Effect.fn('update.recordCompletedSetup')(
  function* (config: RuntimeConfig) {
    yield* withPostUpdateLock(
      config,
      Effect.gen(function* () {
        const state = yield* readPostUpdateState(config);
        yield* writePostUpdateState(config, {...state, completedVersion: yield* currentPackageVersion()});
      }),
    );
  },
  effect =>
    Effect.catch(effect, cause =>
      Console.warn(`WARN Threadnote could not record that the setup is complete: ${errorMessage(cause)}`),
    ),
);

/** The repair of the new release records completion, also when another step of the update failed. */
const forgetCompletedSetup = (config: RuntimeConfig, version: string) =>
  withPostUpdateLock(
    config,
    Effect.gen(function* () {
      const {completedVersion, handledMigrationIds} = yield* readPostUpdateState(config);
      if (completedVersion === version) yield* writePostUpdateState(config, {handledMigrationIds});
    }),
    5_000,
  ).pipe(Effect.ignore);

const withPostUpdateLock = Effect.fn('update.withPostUpdateLock')(function* <A, E, R>(
  config: RuntimeConfig,
  effect: Effect.Effect<A, E, R>,
  waitTimeoutMilliseconds: number = POST_UPDATE_LOCK_OPTIONS.waitTimeoutMilliseconds,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lockPath = path.join(config.agentContextHome, 'locks', 'post-update-migrations.lock');
  return yield* withExclusiveFileLock(fs, lockPath, {...POST_UPDATE_LOCK_OPTIONS, waitTimeoutMilliseconds}, effect);
});

const hasCodeGraphIndex = Effect.fn('update.hasCodeGraphIndex')(function* (config: RuntimeConfig) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = codeGraphRepositoriesRoot(path, config.agentContextHome);
  if (!(yield* fs.exists(root))) return false;
  for (const repository of yield* fs.readDirectory(root)) {
    const files = yield* fs.readDirectory(path.join(root, repository)).pipe(Effect.orElseSucceed(() => []));
    if (EffectArray.some(files, file => CODE_GRAPH_DATABASE_FILE.test(file))) return true;
  }
  return false;
});

export function maybeRunPostUpdateAfterRepair(config: RuntimeConfig, options: {readonly dryRun: boolean}) {
  return Effect.gen(function* () {
    const system = yield* SystemInfo;
    const toVersion = yield* currentPackageVersion();
    const interactive = system.stdinIsTTY && system.stdoutIsTTY;
    yield* runApplicablePostUpdateMigrations(config, {
      dryRun: options.dryRun,
      fromVersion: '0.0.0',
      interactive,
      markHandled: true,
      repairFallback: true,
      toVersion,
      yes: false,
    });
  });
}

/**
 * Run a subprocess with live stdout/stderr. Interactive TTYs inherit stdio;
 * non-TTY callers (including the detached auto-update worker) pipe and capture
 * output so a non-zero exit still has a diagnosable message. Dry-run defers to
 * `maybeRun` so it only prints the command it would run.
 */
function runStreamingSubcommand(
  dryRun: boolean,
  executable: string,
  args: readonly string[],
  announce: boolean = true,
  acceptedExitCodes: readonly number[] = [0],
) {
  if (dryRun) {
    return maybeRunEffect(true, executable, args).pipe(
      Effect.asVoid,
      Effect.mapError(cause => applicationError('run interactive subcommand', cause)),
    );
  }
  return Effect.gen(function* () {
    if (announce) yield* Console.log(`Running: ${formatShellCommand(executable, args)}`);
    const system = yield* SystemInfo;
    const result = yield* runStreamingCommandEffect(executable, args, {
      inheritOutput: system.stdoutIsTTY,
      inheritStdin: system.stdinIsTTY,
    });
    if (!acceptedExitCodes.includes(result.exitCode)) {
      return yield* applicationError(
        'run interactive subcommand',
        UpdateOperationError.make({message: streamingSubcommandFailureMessage(executable, args, result)}),
      );
    }
  });
}

/** @internal Exported so failure-text redaction and truncation can be property-tested. */
export function streamingSubcommandFailureMessage(
  executable: string,
  args: readonly string[],
  result: {readonly exitCode: number; readonly stderr: string; readonly stdout: string},
): string {
  // An update failure can reach diagnostics and issue reports, so its command text also hides local paths.
  const command = redactSensitiveText(formatShellCommand(executable, args));
  const preferred = redactSensitiveText(
    Effect2.pipe(result.stderr, EffectString.trim) || Effect2.pipe(result.stdout, EffectString.trim),
  );
  if (preferred.length === 0) {
    return `${command} exited with ${result.exitCode}.`;
  }
  const truncated =
    preferred.length > STREAMING_SUBCOMMAND_FAILURE_DETAIL_LIMIT
      ? `…${Effect2.pipe(preferred, EffectString.slice(-STREAMING_SUBCOMMAND_FAILURE_DETAIL_LIMIT))}`
      : preferred;
  return `${command} exited with ${result.exitCode}. ${truncated}`;
}

function getUpdateInfo(
  config: RuntimeConfig,
  options: {
    readonly allowCacheWrite: boolean;
    readonly preferFresh: boolean;
    readonly preferInstalledVersion: boolean;
    readonly source: string;
    readonly requestedChannel: UpdateChannel | undefined;
  },
) {
  return Effect.gen(function* () {
    const packageVersion = yield* currentPackageVersion();
    const standaloneBuild = isStandaloneThreadnoteBuild();
    const runningInstalledRelease =
      options.preferInstalledVersion && standaloneBuild && !isDevelopmentBuildVersion(packageVersion)
        ? (yield* executingInstalledRelease()) !== undefined
        : false;
    const installedVersion = shouldPreferActiveInstalledVersion({
      packageVersion,
      preferInstalledVersion: options.preferInstalledVersion,
      runningInstalledRelease,
      standaloneBuild,
    })
      ? yield* activeInstalledVersion()
      : undefined;
    const currentVersion = installedVersion ?? packageVersion;
    const inferredChannel = selectUpdateChannel(currentVersion);
    const channel = selectUpdateChannel(currentVersion, options.requestedChannel);
    const cached = options.preferFresh ? undefined : yield* readFreshCache(config, options.source, channel);
    const latestVersion =
      cached?.latestVersion ??
      (yield* fetchLatestVersion(options.source, channel, {
        allowCredentialCommand: options.allowCacheWrite,
      }));
    if (!cached && latestVersion !== undefined && options.allowCacheWrite) {
      yield* writeUpdateCache(config, {
        channel,
        checkedAt: DateTime.formatIso(yield* DateTime.now),
        latestVersion,
        source: options.source,
        version: 2,
      });
    }
    const isChannelSwitch =
      latestVersion !== undefined &&
      options.requestedChannel === 'latest' &&
      inferredChannel === 'beta' &&
      selectUpdateChannel(latestVersion) === 'latest';
    const isVersionUpgrade = latestVersion !== undefined && compareVersions(currentVersion, latestVersion) < 0;
    return {
      channel,
      currentVersion,
      installedVersion,
      isChannelSwitch,
      isUpdateAvailable: latestVersion !== undefined && (isChannelSwitch || isVersionUpgrade),
      isVersionUpgrade,
      latestVersion,
      source: options.source,
      usedCache: cached !== undefined,
    };
  });
}

export function shouldPreferActiveInstalledVersion(options: {
  readonly packageVersion: string;
  readonly preferInstalledVersion: boolean;
  readonly runningInstalledRelease: boolean;
  readonly standaloneBuild: boolean;
}): boolean {
  return (
    options.preferInstalledVersion &&
    !requiresFreshStandaloneInstall(options.packageVersion) &&
    (!options.standaloneBuild || isDevelopmentBuildVersion(options.packageVersion) || options.runningInstalledRelease)
  );
}

export function requestedUpdateChannel(options: Pick<UpdateOptions, 'beta' | 'stable'>): UpdateChannel | undefined {
  if (options.beta === true && options.stable === true) {
    throw UpdateOperationError.make({message: 'Choose either --beta or --stable, not both.'});
  }
  if (options.beta === true) {
    return 'beta';
  }
  if (options.stable === true) {
    return 'latest';
  }
  return undefined;
}

export function isUpdateTargetAllowed(
  currentVersion: string,
  targetVersion: string,
  requestedChannel: UpdateChannel | undefined,
): boolean {
  if (compareVersions(currentVersion, targetVersion) <= 0) return true;
  return (
    requestedChannel === 'latest' &&
    selectUpdateChannel(currentVersion) === 'beta' &&
    selectUpdateChannel(targetVersion) === 'latest'
  );
}

export function latestUpdateVersionLabel(channel: UpdateChannel): string {
  return channel === 'beta' ? 'Latest beta-channel version' : 'Latest version';
}

export function requiresFreshStandaloneInstall(version: string): boolean {
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The native split limit truncates results; Effect String split has no limit parameter.
  const major = Number.parseInt(stableVersionCore(version).split('.', 1)[0] ?? '', 10);
  return Number.isSafeInteger(major) && major < 4;
}

export {currentPackageVersion};

export const fetchLatestVersion = Effect.fn('fetchLatestVersion')(function* (
  source: string = DEFAULT_RELEASE_SOURCE,
  channel: UpdateChannel = 'latest',
  options: ReleaseAuthenticationOptions = {},
) {
  const releases = yield* fetchAvailableReleases(source, options);
  const candidates = channel === 'beta' ? releases : EffectArray.filter(releases, release => !release.prerelease);
  return candidates.sort((left, right) => compareVersions(right.version, left.version))[0]?.version;
});

const fetchAvailableReleases = Effect.fn('update.fetchAvailableReleases')(function* (
  source: string,
  options: ReleaseAuthenticationOptions = {},
) {
  const headers = yield* githubReleaseHeaders(source, options);
  const response = yield* getJsonEffect(source, {
    headers,
    timeoutMs: 5000,
  }).pipe(
    Effect.mapError(cause =>
      applicationError(
        'check GitHub for updates',
        UpdateOperationError.make({cause, message: `Could not check GitHub for updates: ${errorMessage(cause)}`}),
      ),
    ),
  );
  if (!EffectArray.isArray(response.body)) {
    return yield* applicationError(
      'check GitHub for updates',
      UpdateOperationError.make({message: 'GitHub releases response was not an array.'}),
    );
  }
  return EffectArrayPipe(response.body, __effectFlatMapValues =>
    EffectArray.flatMap(__effectFlatMapValues, (value, __effectFlatMapIndex) =>
      __effectFlatMapIndex in __effectFlatMapValues ? parseAvailableRelease(value) : [],
    ),
  );
});

function parseAvailableRelease(value: unknown): readonly AvailableRelease[] {
  if (!isJsonObject(value) || value.draft === true || value.immutable !== true || typeof value.tag_name !== 'string') {
    return [];
  }
  const version = Effect2.pipe(value.tag_name, EffectString.trim, EffectString.replace(/^v/, ''));
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version) || !EffectArray.isArray(value.assets)) {
    return [];
  }
  const assets = EffectArray.flatMap(value.assets, asset => {
    if (!isJsonObject(asset) || typeof asset.name !== 'string' || typeof asset.browser_download_url !== 'string') {
      return [];
    }
    return [{name: asset.name, url: asset.browser_download_url}];
  });
  return [{assets, immutable: true, prerelease: value.prerelease === true, version}];
}

const readFreshCache = Effect.fn('update.readFreshCache')(function* (
  config: RuntimeConfig,
  source: string,
  channel: UpdateChannel,
) {
  const rawCache = yield* readFileIfExists(yield* updateCachePath(config));
  if (!rawCache) {
    return undefined;
  }
  const parsedResult = Result.try((): unknown => JSON.parse(rawCache));
  if (Result.isFailure(parsedResult)) {
    return undefined;
  }
  const parsed = parsedResult.success;
  if (
    !isJsonObject(parsed) ||
    parsed.version !== 2 ||
    parsed.channel !== channel ||
    typeof parsed.checkedAt !== 'string' ||
    typeof parsed.latestVersion !== 'string' ||
    parsed.source !== source
  ) {
    return undefined;
  }
  const checkedAt = Date.parse(parsed.checkedAt);
  if (!Number.isFinite(checkedAt) || (yield* Clock.currentTimeMillis) - checkedAt > UPDATE_CHECK_TTL_MS) {
    return undefined;
  }
  return {
    channel,
    checkedAt: parsed.checkedAt,
    latestVersion: parsed.latestVersion,
    source,
    version: 2,
  } satisfies UpdateCache;
});

const writeUpdateCache = Effect.fn('update.writeCache')(function* (config: RuntimeConfig, cache: UpdateCache) {
  const fs = yield* FileSystem.FileSystem;
  yield* ensureDirectory(config.agentContextHome, false);
  yield* fs.writeFileString(yield* updateCachePath(config), `${JSON.stringify(cache, null, 2)}\n`, {mode: 0o600});
});

const updateCachePath = Effect.fn('update.cachePath')(function* (config: RuntimeConfig) {
  const path = yield* Path.Path;
  return path.join(config.agentContextHome, 'update-check.json');
});

const runApplicablePostUpdateMigrations = Effect.fn('update.runApplicableMigrations')(function* (
  config: RuntimeConfig,
  options: PostUpdateMigrationRunOptions,
) {
  const run = runApplicablePostUpdateMigrationsUnlocked(config, options);
  return yield* options.dryRun ? run : withPostUpdateLock(config, run);
});

const runApplicablePostUpdateMigrationsUnlocked = Effect.fn('update.runApplicableMigrationsUnlocked')(function* (
  config: RuntimeConfig,
  options: PostUpdateMigrationRunOptions,
) {
  const system = yield* SystemInfo;
  if (!options.dryRun) yield* removeInterruptedPostUpdateStateWrites(config);
  const state = yield* readPostUpdateState(config);
  const migrations = yield* applicablePostUpdateMigrations(config, {
    fromVersion: options.fromVersion,
    handledMigrationIds: state.handledMigrationIds,
    toVersion: options.toVersion,
  });
  if (migrations.length === 0) {
    return;
  }

  const threadnoteCommand = currentThreadnoteCommand(system) ?? THREADNOTE_COMMAND;
  let announced = false;
  const handledMigrationIds = new Set(state.handledMigrationIds);
  const checkpoint = (migrationId: string) => {
    if (options.dryRun || !options.markHandled || handledMigrationIds.has(migrationId)) return Effect.void;
    handledMigrationIds.add(migrationId);
    return writePostUpdateState(config, {...state, handledMigrationIds: [...handledMigrationIds].sort()});
  };
  for (const migration of migrations) {
    if (!(yield* migrationRequirementsSatisfied(config, migration))) {
      if (!options.dryRun) yield* checkpoint(migration.id);
      continue;
    }
    if (!announced) {
      announced = true;
      if (options.repairFallback === true) {
        yield* Console.log('');
        yield* Console.log('Repair found package post-update actions.');
        yield* Console.log(
          'This also covers updates launched by older Threadnote versions that only knew how to run repair.',
        );
        if (!options.interactive) {
          yield* Console.log(
            'This process is non-interactive, so Threadnote will print the manual migration command instead of prompting.',
          );
          yield* Console.log(
            `Run the prompt manually with: threadnote post-update --from-version 0.0.0 --to-version ${options.toVersion}`,
          );
        }
      }
      yield* Console.log('');
      yield* Console.log('Post-update actions are available.');
    }
    yield* printPostUpdateMigration(migration);
    // Agents start the automatic update, so a workflow can be running. An older process cannot find a moved record.
    if (migration.requiresUnmigratedWorkflowRecords === true && (yield* isAutomaticUpdateRunning())) {
      yield* Console.log('The automatic update does not move the records while agents can use them.');
      yield* sendSystemNotification({
        body: 'Workflow records wait to move out of memory. Close your agents, then run: threadnote migrate-workflow-records --apply',
        title: 'Threadnote workflow records',
      });
      continue;
    }
    if (migration.requiresExplicitTelemetryConsent === true) {
      yield* runStreamingSubcommand(options.dryRun, threadnoteCommand, migration.commandArgs);
      if (options.dryRun) {
        yield* Console.log('After reviewing the preview, explicit consent would still require:');
        yield* Console.log(`  ${formatMigrationCommand(threadnoteCommand, [...migration.commandArgs, '--apply'])}`);
        continue;
      }
      const accepted =
        options.interactive &&
        (yield* promptForConfirmation('Apply the current anonymous telemetry consent now? [y/N] '));
      if (!accepted) {
        yield* Console.log('Telemetry remains disabled. After reviewing the preview, renew explicitly with:');
        yield* Console.log(`  ${formatMigrationCommand(threadnoteCommand, [...migration.commandArgs, '--apply'])}`);
        if (!options.interactive) {
          yield* sendSystemNotification({
            body: 'Anonymous telemetry remains off after its data contract changed. Run threadnote telemetry enable, review the preview, then apply consent explicitly.',
            title: 'Threadnote telemetry consent review',
          });
        }
        continue;
      }
      yield* runStreamingSubcommand(false, threadnoteCommand, [...migration.commandArgs, '--apply']);
      if (yield* migrationRequirementsSatisfied(config, migration)) {
        return yield* applicationError(
          'verify post-update telemetry consent',
          UpdateOperationError.make({
            message: `Migration ${migration.id} exited successfully but telemetry consent still requires renewal; it was not marked handled.`,
          }),
        );
      }
      yield* checkpoint(migration.id);
      for (const instruction of migration.instructions) yield* Console.log(instruction);
      continue;
    }
    if (!options.dryRun && !options.yes) yield* printMigrationCount(config, migration);
    const accepted =
      options.dryRun ||
      options.yes ||
      (options.interactive && (yield* promptForConfirmation('Apply this migration now? [y/N] ')));
    if (!accepted) {
      yield* Console.log('Skipped. Run manually later:');
      yield* Console.log(`  ${formatMigrationCommand(threadnoteCommand, migration.commandArgs)}`);
      if (options.interactive && migration.markHandledWhenSkipped === true) {
        yield* checkpoint(migration.id);
      }
      continue;
    }
    yield* runStreamingSubcommand(options.dryRun, threadnoteCommand, migration.commandArgs);
    if (!options.dryRun) {
      // A workflow that runs during the move can add a record, so only the home migrations must leave nothing behind.
      if (hasAuthoritativeHomeRequirements(migration) && (yield* migrationRequirementsSatisfied(config, migration))) {
        return yield* applicationError(
          'verify post-update migration',
          UpdateOperationError.make({
            message: `Migration ${migration.id} exited successfully but its filesystem requirements remain pending; it was not marked handled.`,
          }),
        );
      }
      yield* checkpoint(migration.id);
      for (const instruction of migration.instructions) {
        yield* Console.log(instruction);
      }
    } else {
      yield* Console.log('After this migration succeeds, Threadnote will print:');
      for (const instruction of migration.instructions) {
        yield* Console.log(`  ${instruction}`);
      }
    }
  }
});

/** Shows how much a migration changes, so that a person can answer the question. */
const printMigrationCount = Effect.fn('update.printMigrationCount')(function* (
  config: RuntimeConfig,
  migration: PostUpdateMigration,
) {
  if (migration.requiresUnmigratedWorkflowRecords === true) {
    const {moved} = yield* migrateWorkflowRecords(config, {apply: false});
    yield* Console.log(`This moves ${moved} workflow record(s).`);
  }
  if (migration.requiresHandoffBacklog === true) {
    const handoffs = yield* planHandoffRetirement(config, {cwd: yield* getInvocationCwd()});
    yield* Console.log(`This archives ${handoffs.length} old handoff(s).`);
  }
});

const applicablePostUpdateMigrations = Effect.fn('update.applicableMigrations')(function* (
  config: RuntimeConfig,
  options: {
    readonly fromVersion: string;
    readonly handledMigrationIds: readonly string[];
    readonly toVersion: string;
  },
) {
  const migrations = yield* readPostUpdateMigrations();
  const handled = new Set(options.handledMigrationIds);
  const applicable: PostUpdateMigration[] = [];
  for (const migration of migrations) {
    if (handled.has(migration.id) && !hasAuthoritativeRequirements(migration)) {
      continue;
    }
    if (compareVersions(options.fromVersion, migration.introducedIn) >= 0 && !hasAuthoritativeRequirements(migration)) {
      continue;
    }
    if (!postUpdateMigrationReached(migration, options.fromVersion, options.toVersion)) {
      continue;
    }
    if (!(yield* migrationRequirementsSatisfied(config, migration))) {
      continue;
    }
    applicable.push(migration);
  }
  return applicable;
});

const migrationRequirementsSatisfied = Effect.fn('update.migrationRequirementsSatisfied')(function* (
  config: RuntimeConfig,
  migration: PostUpdateMigration,
) {
  if (migration.requiresLegacyHandoffs === true && !(yield* hasLegacyLifecycleHandoffCandidates(config))) {
    return false;
  }
  if (
    migration.requiresLegacyHomeMigration === true &&
    !(yield* isLegacyHomeMigrationPending({targetHome: config.agentContextHome}))
  ) {
    return false;
  }
  if (
    migration.requiresPendingHomeMigration === true &&
    !(yield* isThreadnoteHomeMigrationPending({targetHome: config.agentContextHome}))
  ) {
    return false;
  }
  if (migration.requiresProjectNameConsolidation === true && !(yield* hasProjectNameMigrationCandidates(config))) {
    return false;
  }
  if (migration.requiresUnmigratedWorkflowRecords === true && !(yield* hasUnmigratedWorkflowRecords(config))) {
    return false;
  }
  if (migration.requiresHandoffBacklog === true && !(yield* hasHandoffBacklog(config))) {
    return false;
  }
  if (
    migration.requiresTelemetryConsentRenewal === true &&
    (yield* readTelemetryConsentRenewal(config).pipe(Effect.orElseSucceed(() => undefined))) === undefined
  ) {
    return false;
  }
  return true;
});

function hasAuthoritativeRequirements(migration: PostUpdateMigration): boolean {
  return (
    hasAuthoritativeHomeRequirements(migration) ||
    migration.requiresTelemetryConsentRenewal === true ||
    migration.requiresUnmigratedWorkflowRecords === true ||
    migration.requiresHandoffBacklog === true
  );
}

function hasAuthoritativeHomeRequirements(migration: PostUpdateMigration): boolean {
  return migration.requiresLegacyHomeMigration === true || migration.requiresPendingHomeMigration === true;
}

const readPostUpdateMigrations = Effect.fn('update.readPostUpdateMigrations')(function* () {
  const path = yield* Path.Path;
  const raw = yield* readFileIfExists(path.join(yield* toolRoot(), 'config', POST_UPDATE_MIGRATIONS_FILE));
  if (!raw) {
    return [];
  }
  const parsed = yield* Effect.try({
    try: (): unknown => JSON.parse(raw),
    catch: cause => UpdateOperationError.make({cause, message: `Could not parse ${POST_UPDATE_MIGRATIONS_FILE}.`}),
  });
  if (!isJsonObject(parsed) || !EffectArray.isArray(parsed.migrations)) {
    throw UpdateOperationError.make({message: `${POST_UPDATE_MIGRATIONS_FILE} must contain a migrations array.`});
  }
  return EffectArray.map(parsed.migrations, parsePostUpdateMigration);
});

function parsePostUpdateMigration(value: unknown): PostUpdateMigration {
  if (
    !isJsonObject(value) ||
    typeof value.id !== 'string' ||
    typeof value.introducedIn !== 'string' ||
    typeof value.title !== 'string' ||
    !EffectArray.isArray(value.description) ||
    !EffectArray.isArray(value.commandArgs) ||
    !EffectArray.isArray(value.instructions)
  ) {
    throw UpdateOperationError.make({message: `Invalid entry in ${POST_UPDATE_MIGRATIONS_FILE}.`});
  }
  const commandArgs = stringArray(value, 'commandArgs');
  const requiresExplicitTelemetryConsent = value.requiresExplicitTelemetryConsent === true;
  const requiresTelemetryConsentRenewal = value.requiresTelemetryConsentRenewal === true;
  if (
    requiresExplicitTelemetryConsent !== requiresTelemetryConsentRenewal ||
    (requiresExplicitTelemetryConsent &&
      (commandArgs.length !== 2 || commandArgs[0] !== 'telemetry' || commandArgs[1] !== 'enable'))
  ) {
    throw UpdateOperationError.make({
      message: `Invalid explicit telemetry consent entry in ${POST_UPDATE_MIGRATIONS_FILE}.`,
    });
  }
  return {
    appliesToPrereleases: value.appliesToPrereleases === true,
    commandArgs,
    description: stringArray(value, 'description'),
    id: value.id,
    instructions: stringArray(value, 'instructions'),
    introducedIn: value.introducedIn,
    markHandledWhenSkipped: value.markHandledWhenSkipped === true,
    requiresExplicitTelemetryConsent,
    requiresLegacyHandoffs: value.requiresLegacyHandoffs === true,
    requiresLegacyHomeMigration: value.requiresLegacyHomeMigration === true,
    requiresPendingHomeMigration: value.requiresPendingHomeMigration === true,
    requiresUnmigratedWorkflowRecords: value.requiresUnmigratedWorkflowRecords === true,
    requiresHandoffBacklog: value.requiresHandoffBacklog === true,
    requiresProjectNameConsolidation: value.requiresProjectNameConsolidation === true,
    requiresTelemetryConsentRenewal,
    title: value.title,
  };
}

function postUpdateMigrationReached(migration: PostUpdateMigration, fromVersion: string, toVersion: string): boolean {
  if (compareVersions(migration.introducedIn, toVersion) <= 0) {
    return true;
  }
  return (
    migration.appliesToPrereleases === true &&
    compareVersions(fromVersion, toVersion) < 0 &&
    stableVersionCore(migration.introducedIn) === stableVersionCore(toVersion) &&
    Effect2.pipe(toVersion, EffectString.includes('-'))
  );
}

function stableVersionCore(version: string): string {
  // oxlint-disable-next-line effecttsgo/prefer-effect-string -- The native split limit truncates results; Effect String split has no limit parameter.
  return Effect2.pipe(version, EffectString.trim, EffectString.replace(/^v/, '')).split(/[+-]/, 1)[0] ?? '';
}

function stringArray(value: JsonObject, key: string): readonly string[] {
  const raw = value[key];
  if (!EffectArray.isArray(raw) || !EffectArray.every(raw, item => typeof item === 'string')) {
    throw UpdateOperationError.make({message: `Invalid ${key} in ${POST_UPDATE_MIGRATIONS_FILE}.`});
  }
  return raw;
}

const printPostUpdateMigration = Effect.fn('update.printPostUpdateMigration')(function* (
  migration: PostUpdateMigration,
) {
  yield* Console.log('');
  yield* Console.log(`${migration.title} (${migration.introducedIn})`);
  for (const line of migration.description) {
    yield* Console.log(`- ${line}`);
  }
});

function formatMigrationCommand(executable: string, args: readonly string[]): string {
  return EffectArray.join(
    EffectArray.map([executable, ...args], part => (/\s/.test(part) ? JSON.stringify(part) : part)),
    ' ',
  );
}

function currentThreadnoteCommand(system: SystemInfoShape): string | undefined {
  const executable = Effect2.pipe(system.executablePath, EffectString.trim);
  return executable || undefined;
}

const readPostUpdateState = Effect.fn('update.readPostUpdateState')(function* (config: RuntimeConfig) {
  const fs = yield* FileSystem.FileSystem;
  const statePath = yield* postUpdateStatePath(config);
  if (!(yield* fs.exists(statePath))) {
    const initial: PostUpdateState = {handledMigrationIds: []};
    return initial;
  }
  const raw = yield* fs.readFileString(statePath);
  const parsedResult = Result.try((): unknown => JSON.parse(raw));
  if (Result.isFailure(parsedResult)) {
    return yield* UpdateOperationError.make({message: `Post-update state is invalid and was preserved: ${statePath}`});
  }
  const parsed = parsedResult.success;
  if (!isJsonObject(parsed) || !EffectArray.isArray(parsed.handledMigrationIds)) {
    return yield* UpdateOperationError.make({message: `Post-update state is invalid and was preserved: ${statePath}`});
  }
  if (!EffectArray.every(parsed.handledMigrationIds, (id): id is string => typeof id === 'string')) {
    return yield* UpdateOperationError.make({message: `Post-update state is invalid and was preserved: ${statePath}`});
  }
  return {
    ...(typeof parsed.completedVersion === 'string' ? {completedVersion: parsed.completedVersion} : {}),
    handledMigrationIds: [...new Set(parsed.handledMigrationIds)].sort(),
  };
});

const removeInterruptedPostUpdateStateWrites = Effect.fn('update.removeInterruptedStateWrites')(function* (
  config: RuntimeConfig,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!(yield* fs.exists(config.agentContextHome))) return;
  for (const name of yield* fs.readDirectory(config.agentContextHome)) {
    if (/^\.post-update-state\.json\.[0-9a-f-]+\.tmp$/i.test(name)) {
      yield* fs.remove(path.join(config.agentContextHome, name), {force: true});
    }
  }
});

const writePostUpdateState = Effect.fn('update.writePostUpdateState')(function* (
  config: RuntimeConfig,
  state: PostUpdateState,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const crypto = yield* SecureRandom.SecureRandom;
  const target = yield* postUpdateStatePath(config);
  const temporary = path.join(path.dirname(target), `.${path.basename(target)}.${yield* crypto.uuidV4()}.tmp`);
  yield* ensureDirectory(config.agentContextHome, false);
  yield* Effect.gen(function* () {
    yield* fs.writeFileString(temporary, `${JSON.stringify(state, null, 2)}\n`, {flag: 'wx', mode: 0o600});
    yield* syncWritableFile(fs, temporary);
    yield* fs.rename(temporary, target);
    yield* syncDirectoryBestEffort(fs, path.dirname(target));
  }).pipe(Effect.ensuring(fs.remove(temporary, {force: true}).pipe(Effect.ignore)));
});

const postUpdateStatePath = Effect.fn('update.postUpdateStatePath')(function* (config: RuntimeConfig) {
  const path = yield* Path.Path;
  return path.join(config.agentContextHome, POST_UPDATE_STATE_FILE);
});

export function releaseSource(environment: NodeJS.ProcessEnv): string {
  return resolveReleaseSource(undefined, false, environment);
}

export function resolveReleaseSource(
  source: string | undefined,
  allowUntrustedSource: boolean | undefined,
  environment: NodeJS.ProcessEnv,
): string {
  const untrustedSourceAllowed = allowsUntrustedSource(allowUntrustedSource, environment);
  const normalized = normalizeReleaseSource(
    source ?? environment[RELEASE_SOURCE_ENV] ?? DEFAULT_RELEASE_SOURCE,
    untrustedSourceAllowed,
  );
  if (!isOfficialGitHubReleasesUrl(normalized) && !untrustedSourceAllowed) {
    throw UpdateOperationError.make({
      message: `Refusing custom release source ${normalized}. Use the official GitHub releases API, pass --allow-untrusted-source, or set ${ALLOW_UNTRUSTED_SOURCE_ENV}=1 only for an approved mirror.`,
    });
  }
  return normalized;
}

function normalizeReleaseSource(source: string, untrustedSourceAllowed: boolean): string {
  const url = new URL(source);
  const localDevelopmentSource =
    untrustedSourceAllowed &&
    url.protocol === 'http:' &&
    (url.hostname === '127.0.0.1' || url.hostname === 'localhost' || url.hostname === '[::1]');
  if (url.protocol !== 'https:' && !localDevelopmentSource) {
    throw UpdateOperationError.make({message: `Release source must use https: ${source}`});
  }
  return url.toString();
}

function allowsUntrustedSource(option: boolean | undefined, environment: NodeJS.ProcessEnv): boolean {
  if (option === true) {
    return true;
  }
  const envValue = Effect2.pipe(
    environment[ALLOW_UNTRUSTED_SOURCE_ENV],
    effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.trim),
    effectOptionalString =>
      effectOptionalString == null ? undefined : Effect2.pipe(effectOptionalString, EffectString.toLowerCase),
  );
  return envValue === '1' || envValue === 'true' || envValue === 'yes';
}

function isUpdateNotificationDisabled(environment: NodeJS.ProcessEnv): boolean {
  return (
    environment.CI !== undefined ||
    environment.NO_UPDATE_NOTIFIER !== undefined ||
    environment.THREADNOTE_NO_UPDATE_CHECK !== undefined
  );
}
