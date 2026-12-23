import {Array as EffectArray, Console, Effect, FileSystem, Option, Path, Schedule, Schema} from 'effect';
import {Command, Flag} from 'effect/cli';
import {fromPromiseInterruptible} from '@threadnote/platform/errors';
import {SystemInfo} from '@threadnote/platform/system';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import type {CliRuntimeRunner} from '../effect/cli_runtime_contract.js';
import {
  argument,
  boolean,
  defaultString,
  describeFlag,
  integerFlag,
  optional,
  optionalChoice,
  optionalString,
  requiredString,
} from '../effect/cli/flags.js';
import {teamMemoryContractText} from '../mcp/toolset.js';
import type {TeamMemoryNotReady} from './config.js';
import type {TeamMemoryHttpApp} from './http.js';

/**
 * `all` runs the writer and serves reads in one pod (single server); `reader` is a scaled-deployment stateless reader
 * replica.
 */
const TEAM_MEMORY_SERVER_ROLES = ['all', 'reader'] as const;
/** A reader whose start failed tries again after this wait. */
const READER_START_RETRY_MILLISECONDS = 5000;
const DEFAULT_TEAM_MEMORY_PORT = 8080;
const DEFAULT_TEAM_MEMORY_ADMIN_PORT = 8081;

/** The environment opt-in for a local directory object store, which does not survive the loss of the machine. */
export const TEAM_MEMORY_ALLOW_LOCAL_OBJECT_STORE_ENV = 'THREADNOTE_TEAM_MEMORY_ALLOW_LOCAL_OBJECT_STORE';

/** The environment opt-in for http in the identity addresses of the config, for a local smoke with a test issuer. */
const TEAM_MEMORY_ALLOW_HTTP_IDENTITY_ENV = 'THREADNOTE_TEAM_MEMORY_ALLOW_HTTP_IDENTITY';

export const TEAM_MEMORY_SERVER_INSTRUCTIONS = `Threadnote team memory. Results are unread threadnote:// pointers that name their share; read useful ones with read_context. ${teamMemoryContractText('share')} Never store secrets, credentials, customer data, or raw logs.`;

export interface TeamMemoryServeOptions {
  readonly adminPort: number;
  readonly config: string | undefined;
  readonly host: string;
  readonly http: boolean;
  readonly port: number;
  readonly role: (typeof TEAM_MEMORY_SERVER_ROLES)[number] | undefined;
}

export class TeamMemoryServeError extends Schema.TaggedError<TeamMemoryServeError, {readonly brand: unique symbol}>()(
  'TeamMemoryServeError',
  {message: Schema.String},
) {}

/**
 * `/readyz` readiness of the reader role: it is ready once it loaded the snapshot and the change feed. A missing
 * embedding model is a warning, not a gate, so it does not appear here.
 */
export const teamMemoryReaderReadiness = (ready: () => boolean) =>
  Effect.sync((): TeamMemoryNotReady | undefined =>
    ready()
      ? undefined
      : {detail: 'the reader has not loaded the snapshot and the change feed yet', reason: 'reader-starting'},
  );

/** Serves the team memory tools over Streamable HTTP until the process stops. */
export const runTeamMemoryServer = Effect.fn('teamMemoryServer.run')(function* (
  runtime: RuntimeConfig,
  options: TeamMemoryServeOptions,
) {
  if (!options.http)
    return yield* TeamMemoryServeError.make({message: 'threadnote serve supports only --http in this release.'});
  if (options.config === undefined || options.role === undefined)
    return yield* TeamMemoryServeError.make({message: 'threadnote serve --http needs --config and --role.'});
  // Load the server stack only for this command, so other CLI commands do not pay for it.
  const [
    {
      makeTeamMemoryConfigSource,
      makeTeamMemoryOnboarding,
      TEAM_MEMORY_SHARE_ONBOARDING_INTERVAL_MILLISECONDS,
      makeTeamMemoryEmbeddingProvisioning,
      teamMemoryShareReadiness,
    },
    {teamMemoryScope},
    {makeTeamMemoryHttpApp},
    mcpServer,
    {currentPackageVersion},
    BunHttpServer,
    {acquireSharedRepositoryHomeLease, readContainerInstanceIdentity},
    {makeTeamMemoryMetrics},
    {startTeamMemoryWriterRole},
    {makeLocalDirectoryObjectStore, makeS3ObjectStore},
    admin,
    {provisionCoreEmbedding},
    {makeTeamMemoryReader},
    {forwardTimeoutMilliseconds, makeTeamMemoryForwarder, makeTeamMemoryReaderRoute},
  ] = yield* fromPromiseInterruptible(
    () =>
      Promise.all([
        import('./config.js'),
        import('./access.js'),
        import('./http.js'),
        import('../mcp/server/index.js'),
        import('../utils.js'),
        import('@effect/platform-bun/BunHttpServer'),
        import('../effect/share/lock.js'),
        import('./metrics.js'),
        import('./recovery.js'),
        import('./object_store.js'),
        import('./admin.js'),
        import('../models/core-embedding.js'),
        import('./reader.js'),
        import('./forward.js'),
      ]),
    cause => cause,
  ).pipe(Effect.orDie);
  // The server owns the data home for its lifetime: laptop share commands cannot run against it at the same time. A
  // crash restart in the same container takes over the lease of its crashed instance at once, though both had the
  // same PID; another container waits for the stale age, because its PID checks prove nothing across PID namespaces.
  // When another process takes the lease, the server stops at its next heartbeat (a third of the stale age, plus one
  // retry of a failed refresh), so the orchestrator restarts it; two writers can overlap for up to that time. The
  // writer fails closed on Linux without the identity: its lease would then fall back to PID checks, which another
  // container can pass.
  const container = yield* readContainerInstanceIdentity();
  if (options.role === 'all' && container !== undefined && container.missing.length > 0)
    return yield* TeamMemoryServeError.make({
      message: `The writer lease needs the container identity, but ${EffectArray.join(container.missing, ' and ')} is empty or cannot be read. Without it, another container could take over the lease of a live writer; the writer does not start.`,
    });
  const instanceIdentity = container?.identity;
  const lease = yield* acquireSharedRepositoryHomeLease(
    runtime.agentContextHome,
    instanceIdentity === undefined ? {} : {instanceIdentity},
  );
  const leaseLost = lease.lost.pipe(
    Effect.tapError(() =>
      Console.error('Team memory server lost the data-home lease to another process; it stops so that it restarts.'),
    ),
  );
  const allowHttpIdentity = (yield* SystemInfo).environment()[TEAM_MEMORY_ALLOW_HTTP_IDENTITY_ENV] === '1';
  if (allowHttpIdentity)
    yield* Console.error(
      `${TEAM_MEMORY_ALLOW_HTTP_IDENTITY_ENV}=1: the identity addresses in the config can use http, so another host on the network could replace the keys of the issuer. Use it only for local runs and tests.`,
    );
  const configSource = yield* makeTeamMemoryConfigSource(options.config, {allowHttpIdentity});
  const platform = yield* Effect.context<FileSystem.FileSystem | Path.Path>();
  // Limits are read once here; a later change logs a warning and applies after a restart.
  const initial = yield* configSource.current;
  // A single server runs the writer in every pod, and the writer never runs without volume recovery. A reader starts
  // from the snapshots and follows the change feed.
  if (initial.objectStore === undefined)
    return yield* TeamMemoryServeError.make({
      message:
        'threadnote serve needs objectStore in the team memory config: the change feed and the snapshots go there.',
    });
  const missingTokens = EffectArray.filter(yield* configSource.bearerTokens, token => token.digest === undefined);
  if (missingTokens.length > 0)
    yield* Console.error(
      `Team memory bearer token ${EffectArray.join(
        EffectArray.map(missingTokens, token => token.label),
        ', ',
      )} is missing, empty or unreadable; requests with that token get 401 until a valid token appears.`,
    );
  const metrics = makeTeamMemoryMetrics();
  const objectStoreConfig = initial.objectStore;
  if (
    'directory' in objectStoreConfig &&
    (yield* SystemInfo).environment()[TEAM_MEMORY_ALLOW_LOCAL_OBJECT_STORE_ENV] !== '1'
  )
    return yield* TeamMemoryServeError.make({
      message: `threadnote serve refuses the local directory object store ${objectStoreConfig.directory}: it does not survive the loss of this machine. Configure an S3 bucket, or set ${TEAM_MEMORY_ALLOW_LOCAL_OBJECT_STORE_ENV}=1 for local runs and tests.`,
    });
  if ('directory' in objectStoreConfig)
    yield* Console.error(
      `Team memory object store is the local directory ${objectStoreConfig.directory}; it is for local runs and tests and does not survive the loss of this machine.`,
    );
  // Recall needs the embedding model in the data home. Provisioning installs the model bundled in the executable and
  // selects it; it is idempotent, so each start verifies it. A failure does not gate `/readyz`: recall serves lexical
  // results, `/readyz` lists a warning code, and a background retry clears it once provisioning succeeds.
  const embedding = yield* makeTeamMemoryEmbeddingProvisioning(provisionCoreEmbedding(runtime));
  const objectStore =
    'directory' in objectStoreConfig
      ? yield* makeLocalDirectoryObjectStore(objectStoreConfig.directory)
      : makeS3ObjectStore(objectStoreConfig);
  const version = yield* currentPackageVersion().pipe(Effect.orElseSucceed(() => '0.0.0'));
  const listen = Effect.fnUntraced(function* (handler: TeamMemoryHttpApp['handler']) {
    const server = yield* BunHttpServer.make({hostname: options.host, port: options.port, idleTimeout: 120});
    yield* server.serve(handler);
    const address = server.address;
    return 'port' in address && typeof address.port === 'number' ? address.port : options.port;
  });

  if (options.role === 'reader') {
    const writerUrl = initial.writerUrl;
    if (writerUrl === undefined)
      return yield* TeamMemoryServeError.make({
        message: 'The reader role needs writerUrl in the team memory config: writes are forwarded to the writer.',
      });
    // A scaled-deployment reader: it keeps no state that a restart loses, so its data home can be an empty volume.
    const reader = yield* makeTeamMemoryReader({metrics, objectStore, runtime});
    // The follow-failure counter exists at 0 from the start, so an alert on its increase sees the first failure.
    yield* metrics.readerFollowFailuresAtZero;
    yield* Effect.forkScoped(
      Effect.andThen(
        reader.start.pipe(
          Effect.tapCause(cause => Effect.logError('Team memory reader start failed; it tries again.', cause)),
          Effect.retry(Schedule.spaced(READER_START_RETRY_MILLISECONDS)),
        ),
        reader.run,
      ),
    );
    const app = yield* makeTeamMemoryHttpApp({
      configSource,
      instructions: TEAM_MEMORY_SERVER_INSTRUCTIONS,
      limits: initial.limits,
      metrics,
      name: 'threadnote',
      productionLogHome: runtime.agentContextHome,
      readerRoute: makeTeamMemoryReaderRoute({
        forwarder: makeTeamMemoryForwarder(writerUrl, forwardTimeoutMilliseconds(initial.limits.toolDeadlineSeconds)),
        reader,
        user: runtime.user,
      }),
      readiness: teamMemoryReaderReadiness(reader.ready),
      warnings: embedding.warnings,
      registerTools: server =>
        mcpServer.registerTeamMemoryTools(server, runtime, {
          label: 'Team memory',
          reader,
          resolve: identity =>
            Effect.map(configSource.current, config => teamMemoryScope(config, runtime.user, identity)),
        }),
      version,
    });
    const port = yield* listen(app.handler);
    yield* Console.error(`Threadnote team memory server (role reader) listening on http://${options.host}:${port}/mcp`);
    return yield* leaseLost;
  }

  const role = yield* startTeamMemoryWriterRole({
    configuredRemote: id =>
      Effect.map(configSource.current, config => EffectArray.findFirst(config.shares, share => share.id === id)).pipe(
        Effect.map(share => Option.getOrUndefined(share)?.remote),
      ),
    metrics,
    objectStore,
    runtime,
    writeRate: initial.limits,
  });
  const writer = role.writer;
  const readiness = Effect.flatMap(configSource.current, config =>
    teamMemoryShareReadiness(runtime, config, writer.hasShare),
  ).pipe(Effect.provideContext(platform));
  const app = yield* makeTeamMemoryHttpApp({
    configSource,
    instructions: TEAM_MEMORY_SERVER_INSTRUCTIONS,
    limits: initial.limits,
    metrics,
    name: 'threadnote',
    pendingRestores: role.recovery.pendingCount,
    productionLogHome: runtime.agentContextHome,
    readiness,
    warnings: embedding.warnings,
    requestRefresh: writer.requestRefresh,
    registerTools: server =>
      mcpServer.registerTeamMemoryTools(server, runtime, {
        label: 'Team memory',
        resolve: identity =>
          Effect.map(configSource.current, config => teamMemoryScope(config, runtime.user, identity)),
        writer,
      }),
    version,
    writer,
  });
  yield* app.sessions.runSweeper;
  const port = yield* listen(app.handler);
  // The operator retry of a stuck share: loopback only, behind a per-run token in the data home.
  const adminServer = yield* BunHttpServer.make({
    hostname: admin.TEAM_MEMORY_ADMIN_HOST,
    // A purge request reads every store before it answers.
    idleTimeout: 255,
    port: options.adminPort,
  });
  const adminAddress = adminServer.address;
  const adminPort = 'port' in adminAddress ? adminAddress.port : options.adminPort;
  // Each admin request is signed for this bound port, so a relay on another port cannot use it.
  yield* adminServer.serve(
    admin.makeTeamMemoryAdminHandler(
      {...writer, purge: role.purges},
      yield* admin.issueTeamMemoryAdminToken(runtime.agentContextHome),
      adminPort,
    ),
  );
  yield* admin.recordTeamMemoryAdminPort(runtime.agentContextHome, adminPort);
  // Config onboarding runs after the HTTP routes are up, so health checks answer while shares clone. Each
  // configured share is served, cloned from its remote when it is not registered yet, in its own fiber. The pass runs
  // again on a schedule, so a share added to the config file needs no restart; `/readyz` reports a share that is not
  // served yet; a newly cloned share has its memories in the change feed before it is served. After each pass, a
  // bucket whose newest snapshot is behind the feed head or lacks a configured share gets the start snapshot once
  // every configured share is served, so a reader that starts before the first write is ready from a snapshot with all
  // shares.
  const onboard = yield* makeTeamMemoryOnboarding(runtime, role.onboarding);
  const onboardPass = Effect.gen(function* () {
    const config = yield* configSource.current;
    yield* onboard(config);
    const outcome = yield* role.publishStartSnapshot(EffectArray.map(config.shares, share => share.id));
    if (outcome === 'published') yield* Console.error('Team memory published the start snapshot.');
  }).pipe(Effect.catchCause(cause => Effect.logError('Team memory config onboarding pass failed.', cause)));
  yield* Effect.forkScoped(
    Effect.repeat(onboardPass, Schedule.spaced(TEAM_MEMORY_SHARE_ONBOARDING_INTERVAL_MILLISECONDS)),
  );
  yield* Console.error(
    `Threadnote team memory admin routes on http://${admin.TEAM_MEMORY_ADMIN_HOST}:${adminPort} (loopback only)`,
  );
  yield* Console.error(
    `Threadnote team memory server (role ${options.role}) listening on http://${options.host}:${port}/mcp`,
  );
  return yield* leaseLost;
}, Effect.scoped);

const adminPortFlag = () =>
  describeFlag(integerFlag('admin-port'), 'Loopback port of the writer admin routes; 0 picks a free port').pipe(
    Flag.withDefault(DEFAULT_TEAM_MEMORY_ADMIN_PORT),
  );

/** The admin commands find the port that the running writer recorded unless `--admin-port` is given. */
const adminCommandPortFlag = () =>
  optional(
    describeFlag(integerFlag('admin-port'), 'Loopback port of the writer admin routes; default: the running writer'),
  );

export function makeServeCommand(withRuntime: CliRuntimeRunner) {
  const retryShare = Command.make(
    'retry-share',
    {adminPort: adminCommandPortFlag(), share: argument('share', 'Share ID to retry')},
    options =>
      withRuntime(config =>
        Effect.gen(function* () {
          const {requestTeamMemoryShareRetry} = yield* fromPromiseInterruptible(
            () => import('./admin.js'),
            cause => cause,
          ).pipe(Effect.orDie);
          yield* Console.log(
            yield* requestTeamMemoryShareRetry(
              config.agentContextHome,
              options.share,
              options.adminPort,
              DEFAULT_TEAM_MEMORY_ADMIN_PORT,
            ),
          );
        }),
      ),
  ).pipe(Command.withDescription('Ask the writer in this pod to retry a stuck share after access is restored'));
  const conflicts = Command.make(
    'conflicts',
    {
      adminPort: adminCommandPortFlag(),
      id: optionalString('id', 'Conflict ID to show with both versions; default: list the newest conflicts'),
      share: argument('share', 'Share ID'),
    },
    options =>
      withRuntime(config =>
        Effect.gen(function* () {
          const {requestTeamMemoryShareConflicts} = yield* fromPromiseInterruptible(
            () => import('./admin.js'),
            cause => cause,
          ).pipe(Effect.orDie);
          yield* Console.log(
            yield* requestTeamMemoryShareConflicts(
              config.agentContextHome,
              options.share,
              options.id,
              options.adminPort,
              DEFAULT_TEAM_MEMORY_ADMIN_PORT,
            ),
          );
        }),
      ),
  ).pipe(
    Command.withDescription('List the rebase conflicts of a share, or show one with the local and the Git version'),
  );
  const resolveConflict = Command.make(
    'resolve-conflict',
    {
      adminPort: adminCommandPortFlag(),
      id: requiredString('id', 'Conflict ID to mark resolved'),
      share: argument('share', 'Share ID'),
    },
    options =>
      withRuntime(config =>
        Effect.gen(function* () {
          const {requestTeamMemoryConflictResolve} = yield* fromPromiseInterruptible(
            () => import('./admin.js'),
            cause => cause,
          ).pipe(Effect.orDie);
          yield* Console.log(
            yield* requestTeamMemoryConflictResolve(
              config.agentContextHome,
              options.share,
              options.id,
              options.adminPort,
              DEFAULT_TEAM_MEMORY_ADMIN_PORT,
            ),
          );
        }),
      ),
  ).pipe(Command.withDescription('Mark one conflict of a share resolved after the operator recovered or dropped it'));
  const purge = Command.make(
    'purge',
    {
      adminPort: adminCommandPortFlag(),
      reason: requiredString('reason', 'Why the memory is purged, for example a ticket; it goes to the server log'),
      target: argument('target', 'Memory URI, share path, or the ID of a partial purge to retry'),
      yes: boolean('yes', 'Purge without a confirmation prompt'),
    },
    options =>
      withRuntime(config =>
        Effect.gen(function* () {
          const [{requestTeamMemoryPurge}, {TEAM_MEMORY_PURGE_LIMITS}, {promptForConfirmation}] =
            yield* fromPromiseInterruptible(
              () => Promise.all([import('./admin.js'), import('./purge_registry.js'), import('../cli_ui.js')]),
              cause => cause,
            ).pipe(Effect.orDie);
          if (
            !options.yes &&
            !(yield* promptForConfirmation(
              `This permanently deletes every version of the memory from the server, the object store and the share Git history, and force-pushes the share branch. It cannot be undone.\nIt cannot remove everything. ${TEAM_MEMORY_PURGE_LIMITS.bucket} ${TEAM_MEMORY_PURGE_LIMITS.git}\nContinue? [y/N] `,
            ))
          ) {
            yield* Console.log('Nothing was purged.');
            return;
          }
          yield* Console.log(
            yield* requestTeamMemoryPurge(
              config.agentContextHome,
              {reason: options.reason, target: options.target},
              options.adminPort,
              DEFAULT_TEAM_MEMORY_ADMIN_PORT,
            ),
          );
        }),
      ),
  ).pipe(Command.withDescription('Permanently delete one memory from the server, the object store and Git history'));
  const purgeStatus = Command.make(
    'purge-status',
    {adminPort: adminCommandPortFlag(), id: argument('id', 'Purge ID')},
    options =>
      withRuntime(config =>
        Effect.gen(function* () {
          const {requestTeamMemoryPurgeStatus} = yield* fromPromiseInterruptible(
            () => import('./admin.js'),
            cause => cause,
          ).pipe(Effect.orDie);
          yield* Console.log(
            yield* requestTeamMemoryPurgeStatus(
              config.agentContextHome,
              options.id,
              options.adminPort,
              DEFAULT_TEAM_MEMORY_ADMIN_PORT,
            ),
          );
        }),
      ),
  ).pipe(Command.withDescription('Show the steps of one purge and their result'));
  const admin = Command.make('admin').pipe(
    Command.withDescription('Operator actions on the running team memory writer (loopback only)'),
    Command.withSubcommands([retryShare, conflicts, resolveConflict, purge, purgeStatus]),
  );
  return Command.make(
    'serve',
    {
      adminPort: adminPortFlag(),
      config: optionalString('config', 'Team memory server config JSON: shares, bearer token file, and limits'),
      host: defaultString('host', 'Interface to bind', '127.0.0.1'),
      http: boolean('http', 'Serve the team memory tools over Streamable HTTP'),
      port: describeFlag(integerFlag('port'), 'TCP port; 0 picks a free port').pipe(
        Flag.withDefault(DEFAULT_TEAM_MEMORY_PORT),
      ),
      role: optionalChoice(
        'role',
        TEAM_MEMORY_SERVER_ROLES,
        'Server role: all (writer and reads in one pod) or reader (a scaled-deployment stateless reader)',
      ),
    },
    options => withRuntime(config => runTeamMemoryServer(config, options)),
  ).pipe(
    Command.withDescription('Serve team memory over HTTP behind a bearer token (opt-in)'),
    Command.withSubcommands([admin]),
  );
}
