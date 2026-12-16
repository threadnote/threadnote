import {
  Array as EffectArray,
  Cause,
  Clock,
  Console,
  Effect,
  type Fiber,
  FileSystem,
  Option,
  Path,
  Predicate,
  Record as EffectRecord,
  Ref,
  Schema,
  Semaphore,
  String as EffectString,
} from 'effect';
import {fromPromiseInterruptible} from '@threadnote/platform/errors';
import {sha256HexSync} from '@threadnote/platform/sha256';
import type {RuntimeConfig} from '@threadnote/workspace/config';
import {cursorCloudMemoryRoot, type CursorCloudMemoryScope, type CursorCloudShareScope} from '../cursor/cloud.js';
import {readTeamsFile, shareTeamAccess} from '../share/index.js';
import {CurrentShareIngestRefusal, type ShareIngestRefusal} from '../share/purge_tombstone.js';
import {catchLogged} from './lane.js';
import type {TeamMemoryS3Config} from './object_store.js';
import type {TeamMemoryWriteRate} from './write_rate.js';

/** Share IDs use the team-name rules of the share registry in the data home. */
const ShareId = Schema.String.check(Schema.isPattern(/^(?!\.+$)[a-z0-9][a-z0-9._-]*$/u));
const PositiveInt = Schema.Int.check(Schema.isGreaterThan(0));

/** A bearer token label: short, lowercase, and safe to put in a log line. */
const TOKEN_LABEL = /^[a-z0-9][a-z0-9-]{0,31}$/u;

const TeamMemoryBearerTokenConfig = Schema.Struct({
  label: Schema.String,
  tokenFile: Schema.String.check(Schema.isMinLength(1)),
  writes: Schema.optionalKey(Schema.Boolean),
});

const TeamMemoryShareConfig = Schema.Struct({
  id: ShareId,
  /**
   * The Git remote of the share. A share that is not in the share registry yet is cloned from it (config
   * onboarding), and a GitHub push webhook names the share by it. A plain `http://` remote is refused: the writer
   * sends its Git token only over HTTPS.
   */
  remote: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^(?!http:\/\/)/iu))),
  /** Durable writes from remote agents. Omitted means no: the share still serves reads, handoffs, and a purge. */
  remoteWrites: Schema.optionalKey(Schema.Boolean),
});

const TeamMemoryLimitsConfig = Schema.Struct({
  recallConcurrency: Schema.optionalKey(PositiveInt),
  recallQueue: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  sessionCap: Schema.optionalKey(PositiveInt),
  sessionIdleSeconds: Schema.optionalKey(PositiveInt),
  toolDeadlineSeconds: Schema.optionalKey(PositiveInt.check(Schema.isLessThan(60))),
  maxRequestBodyBytes: Schema.optionalKey(PositiveInt),
  durableWritesPerMinute: Schema.optionalKey(PositiveInt),
  durableWriteBurst: Schema.optionalKey(PositiveInt),
});

/**
 * Where the change feed and the snapshots go: an S3 bucket, whose credentials come from the environment, never from
 * this file, or, for local runs and tests only, a directory. The writer role refuses to start without it, so a pilot
 * never runs without volume recovery.
 */
const TeamMemoryObjectStoreConfig = Schema.Union([
  Schema.Struct({
    bucket: Schema.String.check(Schema.isMinLength(1)),
    prefix: Schema.optionalKey(Schema.String),
    region: Schema.optionalKey(Schema.String),
    endpoint: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({directory: Schema.String.check(Schema.isMinLength(1))}),
]);

const TeamMemoryServerConfigFile = Schema.Struct({
  version: Schema.Literal(1),
  /** One token, label `gateway`, writes allowed. A config sets this or `bearerTokens`, never both. */
  bearerTokenFile: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  bearerTokens: Schema.optionalKey(Schema.Array(TeamMemoryBearerTokenConfig).check(Schema.isMinLength(1))),
  /** The secret of the optional GitHub push webhook; without it, the webhook route does not exist. */
  githubWebhookSecretFile: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  /**
   * The internal URL of the writer service, for example `http://threadnote-writer:8080`. The reader role needs it: it
   * forwards writes, and reads that its copy cannot serve yet, to the writer. Plain `http` is allowed for an
   * in-cluster Service; a user name, a password, a path, a query and a fragment are refused, so the caller bearer
   * token goes only to the writer origin.
   */
  writerUrl: Schema.optionalKey(
    Schema.String.check(Schema.isPattern(/^https?:\/\/(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?\/?$/u)),
  ),
  shares: Schema.Array(TeamMemoryShareConfig).check(Schema.isMinLength(1)),
  limits: Schema.optionalKey(TeamMemoryLimitsConfig),
  objectStore: Schema.optionalKey(TeamMemoryObjectStoreConfig),
});

const decodeConfigFile = Schema.decodeUnknownEffect(Schema.fromJsonString(TeamMemoryServerConfigFile));

const knownKeys = (fields: Readonly<Record<string, unknown>>) => new Set(EffectRecord.keys(fields));

const KNOWN_ROOT_KEYS = knownKeys(TeamMemoryServerConfigFile.fields);
const KNOWN_SHARE_KEYS = knownKeys(TeamMemoryShareConfig.fields);
const KNOWN_TOKEN_KEYS = knownKeys(TeamMemoryBearerTokenConfig.fields);

/** `durableWritesPerMinute` and `durableWriteBurst` size the durable write token bucket of each share. */
export interface TeamMemoryLimits extends TeamMemoryWriteRate {
  /** The largest `/mcp` POST body; a larger one gets `413` before it is parsed. */
  readonly maxRequestBodyBytes: number;
  readonly recallConcurrency: number;
  readonly recallQueue: number;
  readonly sessionCap: number;
  readonly sessionIdleSeconds: number;
  /** Below the 60-second gateway limit, so a slow call answers before the gateway gives up. */
  readonly toolDeadlineSeconds: number;
}

export const DEFAULT_TEAM_MEMORY_LIMITS: TeamMemoryLimits = Object.freeze({
  durableWriteBurst: 120,
  durableWritesPerMinute: 60,
  maxRequestBodyBytes: 1024 * 1024,
  recallConcurrency: 16,
  recallQueue: 16,
  sessionCap: 256,
  sessionIdleSeconds: 24 * 60 * 60,
  toolDeadlineSeconds: 50,
});

/** The label of the single token a legacy `bearerTokenFile` config means. */
export const TEAM_MEMORY_LEGACY_TOKEN_LABEL = 'gateway';

export interface TeamMemoryBearerToken {
  readonly label: string;
  readonly tokenFile: string;
  /** Omitted in the file means writes are allowed. */
  readonly writes: boolean;
}

export interface TeamMemoryShare {
  readonly id: string;
  readonly remote?: string;
  /**
   * Durable writes from remote agents. Omitted means no. The share stays registered read-write: readiness requires
   * that, and a purge still pushes.
   */
  readonly remoteWrites?: boolean;
}

export interface TeamMemoryServerConfig {
  /**
   * The legacy single token file, when the config has not been normalized to `bearerTokens`. Prefer `bearerTokens`.
   */
  readonly bearerTokenFile?: string;
  readonly bearerTokens?: readonly TeamMemoryBearerToken[];
  readonly githubWebhookSecretFile?: string;
  /** The writer service URL of the reader role. */
  readonly writerUrl?: string;
  readonly limits: TeamMemoryLimits;
  /** The S3 bucket, or a local directory (an absolute path) for local runs and tests. */
  readonly objectStore?: TeamMemoryS3Config | {readonly directory: string};
  readonly shares: readonly TeamMemoryShare[];
}

export class TeamMemoryConfigError extends Schema.TaggedError<TeamMemoryConfigError, {readonly brand: unique symbol}>()(
  'TeamMemoryConfigError',
  {message: Schema.String},
) {}

/** One configured bearer token after its file is read. `digest` is absent when the file is missing, empty, or unreadable. */
export interface TeamMemoryResolvedBearerToken {
  readonly digest: string | undefined;
  readonly label: string;
  readonly writes: boolean;
}

export interface TeamMemoryConfigSource {
  /** The current config. A changed file is read again; an invalid change keeps the last valid config. */
  readonly current: Effect.Effect<TeamMemoryServerConfig>;
  /**
   * The configured bearer tokens, each read again when its file changes. A missing, empty, or unreadable file has
   * `digest: undefined`. The server is ready only when every file is readable. Only the digest of a token is kept.
   */
  readonly bearerTokens: Effect.Effect<readonly TeamMemoryResolvedBearerToken[]>;
  /**
   * The GitHub webhook secret, read again when its file changes. `undefined` when the config names no secret file,
   * or the file is missing, empty or unreadable: the webhook route then does not exist.
   */
  readonly githubWebhookSecret?: Effect.Effect<string | undefined>;
}

/** Files are checked at most this often, so a request does not pay for a `stat` each time. */
export const TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS = 1000;

interface FileVersion {
  readonly mtime: number;
  readonly size: string;
  readonly ino: string;
}

const fileVersion = (info: FileSystem.File.Info): FileVersion => ({
  ino: String(Option.getOrUndefined(info.ino) ?? ''),
  mtime: Option.getOrUndefined(Option.map(info.mtime, date => date.getTime())) ?? 0,
  size: String(info.size),
});

const sameVersion = (left: FileVersion | undefined, right: FileVersion) =>
  left !== undefined && left.mtime === right.mtime && left.size === right.size && left.ino === right.ino;

/**
 * Keeps the parsed content of one file and reads it again only when its stat changes, at most once per check
 * interval. A failed read or parse keeps the last good value.
 */
const makeReloadingFile = Effect.fnUntraced(function* <A>(
  path: string,
  parse: (text: string) => Effect.Effect<A, TeamMemoryConfigError>,
  onReload: (previous: A, next: A) => Effect.Effect<void> = () => Effect.void,
) {
  const fs = yield* FileSystem.FileSystem;
  const load = Effect.gen(function* () {
    const info = yield* fs.stat(path);
    const text = yield* fs.readFileString(path);
    return {value: yield* parse(text), version: fileVersion(info)};
  }).pipe(
    Effect.mapError(error =>
      Schema.is(TeamMemoryConfigError)(error)
        ? error
        : TeamMemoryConfigError.make({message: `${path}: ${error.message}`}),
    ),
  );
  let state = yield* load;
  let checkedAt = yield* Clock.currentTimeMillis;
  const current = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (now - checkedAt < TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS) return state.value;
    checkedAt = now;
    const info = yield* Effect.option(fs.stat(path));
    if (Option.isNone(info) || sameVersion(state.version, fileVersion(info.value))) return state.value;
    const reloaded = yield* Effect.result(load);
    if (reloaded._tag === 'Success') {
      const previous = state.value;
      state = reloaded.success;
      yield* onReload(previous, state.value);
    } else yield* Console.error(`Kept the last valid ${path}: ${reloaded.failure.message}`);
    return state.value;
  });
  return {read: current};
});

const invalidConfig = (message: string) => Effect.fail(TeamMemoryConfigError.make({message}));

const configRecord = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  Predicate.isObject(value) && !EffectArray.isArray(value) ? value : undefined;

/** Names a typo such as `remoteWrite` without failing the config. The schema ignores unknown keys. */
const warnUnknownKeys = (record: Readonly<Record<string, unknown>>, known: ReadonlySet<string>, subject: string) =>
  Effect.gen(function* () {
    for (const key of EffectRecord.keys(record)) {
      if (!known.has(key)) yield* Console.error(`Team memory config: ${subject} has unknown key ${key}.`);
    }
  });

/**
 * Unknown keys of the root and of a share only warn: a misspelled `remoteWrites` leaves the share read-only. An unknown
 * key of a bearer token fails the config, because a misspelled `writes: false` would leave the token writable. The
 * message names the token by its label, or by its position when the label is not valid, and never a value.
 */
const checkUnknownConfigKeys = (text: string) =>
  Effect.gen(function* () {
    const parsed = Option.getOrUndefined(
      yield* Effect.option(Effect.try({catch: () => undefined, try: (): unknown => JSON.parse(text)})),
    );
    const root = configRecord(parsed);
    if (root === undefined) return;
    yield* warnUnknownKeys(root, KNOWN_ROOT_KEYS, 'config');
    const shares = EffectArray.isArray(root.shares) ? root.shares : [];
    let shareIndex = 0;
    for (const share of shares) {
      shareIndex += 1;
      const record = configRecord(share);
      if (record === undefined) continue;
      const id = typeof record.id === 'string' ? record.id : String(shareIndex);
      yield* warnUnknownKeys(record, KNOWN_SHARE_KEYS, `share ${id}`);
    }
    const tokens = EffectArray.isArray(root.bearerTokens) ? root.bearerTokens : [];
    let tokenIndex = 0;
    for (const token of tokens) {
      tokenIndex += 1;
      const record = configRecord(token);
      if (record === undefined) continue;
      const label =
        typeof record.label === 'string' && TOKEN_LABEL.test(record.label) ? record.label : String(tokenIndex);
      for (const key of EffectRecord.keys(record))
        if (!KNOWN_TOKEN_KEYS.has(key))
          return yield* invalidConfig(`Invalid team memory config: bearer token ${label} has unknown key ${key}.`);
    }
  });

const duplicateId = (ids: readonly string[]) => {
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id)) return id;
    seen.add(id);
  }
  return undefined;
};

/** The bearer tokens of a config. A legacy `bearerTokenFile` is one token labelled `gateway` with writes allowed. */
export const configuredBearerTokens = (config: TeamMemoryServerConfig): readonly TeamMemoryBearerToken[] =>
  config.bearerTokens ??
  (config.bearerTokenFile === undefined
    ? []
    : [{label: TEAM_MEMORY_LEGACY_TOKEN_LABEL, tokenFile: config.bearerTokenFile, writes: true}]);

export const parseTeamMemoryServerConfig = (text: string, configDirectory: string, path: Path.Path) =>
  checkUnknownConfigKeys(text).pipe(
    Effect.andThen(
      decodeConfigFile(text).pipe(
        Effect.mapError(error => TeamMemoryConfigError.make({message: `Invalid team memory config: ${error.message}`})),
      ),
    ),
    Effect.flatMap(file => {
      const duplicatedShare = duplicateId(EffectArray.map(file.shares, share => share.id));
      if (duplicatedShare !== undefined)
        return invalidConfig(`Invalid team memory config: duplicate share id ${duplicatedShare}.`);
      if (file.bearerTokenFile !== undefined && file.bearerTokens !== undefined)
        return invalidConfig('Invalid team memory config: set bearerTokenFile or bearerTokens, not both.');
      if (file.bearerTokenFile === undefined && file.bearerTokens === undefined)
        return invalidConfig('Invalid team memory config: set bearerTokenFile or bearerTokens.');
      const bearerTokens =
        file.bearerTokens === undefined
          ? [
              {
                label: TEAM_MEMORY_LEGACY_TOKEN_LABEL,
                tokenFile: path.resolve(configDirectory, file.bearerTokenFile ?? ''),
                writes: true,
              },
            ]
          : EffectArray.map(file.bearerTokens, token => ({
              label: token.label,
              tokenFile: path.resolve(configDirectory, token.tokenFile),
              writes: token.writes ?? true,
            }));
      let tokenIndex = 0;
      const seenLabels = new Set<string>();
      const tokenFileLabels = new Map<string, string>();
      for (const token of bearerTokens) {
        tokenIndex += 1;
        if (!TOKEN_LABEL.test(token.label))
          return invalidConfig(
            `Invalid team memory config: bearer token ${tokenIndex} label "${token.label}" must match ${TOKEN_LABEL.source}.`,
          );
        if (seenLabels.has(token.label))
          return invalidConfig(`Invalid team memory config: duplicate bearer token label ${token.label}.`);
        seenLabels.add(token.label);
        const previousLabel = tokenFileLabels.get(token.tokenFile);
        if (previousLabel !== undefined)
          return invalidConfig(
            `Invalid team memory config: bearer tokens ${previousLabel} and ${token.label} use the same token file.`,
          );
        tokenFileLabels.set(token.tokenFile, token.label);
      }
      return Effect.succeed<TeamMemoryServerConfig>({
        bearerTokens,
        ...(file.githubWebhookSecretFile === undefined
          ? {}
          : {githubWebhookSecretFile: path.resolve(configDirectory, file.githubWebhookSecretFile)}),
        ...(file.writerUrl === undefined ? {} : {writerUrl: file.writerUrl}),
        limits: {...DEFAULT_TEAM_MEMORY_LIMITS, ...file.limits},
        ...(file.objectStore === undefined
          ? {}
          : {
              objectStore:
                'directory' in file.objectStore
                  ? {directory: path.resolve(configDirectory, file.objectStore.directory)}
                  : file.objectStore,
            }),
        shares: EffectArray.map(file.shares, share => ({
          id: share.id,
          ...(share.remote === undefined ? {} : {remote: share.remote}),
          remoteWrites: share.remoteWrites === true,
        })),
      });
    }),
  );

const sameLimits = (left: TeamMemoryLimits, right: TeamMemoryLimits) =>
  EffectArray.every(EffectRecord.keys(DEFAULT_TEAM_MEMORY_LIMITS), key => left[key] === right[key]);

interface TokenSnapshot {
  readonly checkedAt: number;
  readonly key: string;
  readonly tokens: readonly TeamMemoryResolvedBearerToken[];
}

interface SecretState {
  readonly checkedAt: number;
  readonly file: string | undefined;
  readonly secret: string | undefined;
}

/** Reads the server config at start, and again whenever the file changes, without a restart. */
export const makeTeamMemoryConfigSource = Effect.fnUntraced(function* (configPath: string) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const absolute = path.resolve(configPath);
  let loggedReadOnlyShares: string | undefined;
  const reportReadOnlyShares = (config: TeamMemoryServerConfig) =>
    Effect.gen(function* () {
      const ids = EffectArray.join(
        EffectArray.map(
          EffectArray.filter(config.shares, share => share.remoteWrites !== true),
          share => share.id,
        ),
        ', ',
      );
      if (ids === loggedReadOnlyShares) return;
      loggedReadOnlyShares = ids;
      yield* Console.error(
        ids.length === 0
          ? 'Team memory shares without remote writes: none.'
          : `Team memory shares without remote writes: ${ids}. Set remoteWrites: true on a share to allow durable writes from remote agents.`,
      );
    });
  const {read: current} = yield* makeReloadingFile(
    absolute,
    text => parseTeamMemoryServerConfig(text, path.dirname(absolute), path),
    // Limits size the recall gate, the session table, the write rate and the deadline when the server starts; they are
    // not resized while requests hold permits or sessions, so a change takes effect only after a restart.
    (previous, next) =>
      Effect.andThen(
        sameLimits(previous.limits, next.limits)
          ? Effect.void
          : Console.error(
              `${absolute}: the limits changed, but limits apply only at start. Restart the server to use them.`,
            ),
        reportReadOnlyShares(next),
      ),
  );
  yield* reportReadOnlyShares(yield* current);

  // Fail closed for a token whose file is missing: that token matches nothing. The server reads every token file
  // again (rate limited) until a valid token appears. A stat can miss a same-size rewrite that keeps the mtime, so
  // every check reads the file content. Only the digest of a token is kept.
  let tokenSnapshot: TokenSnapshot | undefined;
  let loggedSharedSecrets: string | undefined;
  const sharedSecretGroups = (tokens: readonly TeamMemoryResolvedBearerToken[]) => {
    const secrets = new Map<string, string[]>();
    for (const token of tokens) {
      if (token.digest === undefined) continue;
      const labels = secrets.get(token.digest) ?? [];
      labels.push(token.label);
      secrets.set(token.digest, labels);
    }
    const groups: string[] = [];
    for (const labels of secrets.values()) {
      if (labels.length < 2) continue;
      groups.push(EffectArray.join(labels, ' and '));
    }
    return EffectArray.join(groups, '\n');
  };
  const tokenKey = (tokens: readonly TeamMemoryBearerToken[]) =>
    EffectArray.join(
      EffectArray.map(tokens, token => `${token.label}\n${token.tokenFile}\n${token.writes}`),
      '\n',
    );
  const readTokens = (tokens: readonly TeamMemoryBearerToken[], now: number) =>
    Effect.gen(function* () {
      const resolved: TeamMemoryResolvedBearerToken[] = [];
      for (const token of tokens) {
        const text = yield* Effect.option(fs.readFileString(token.tokenFile));
        const trimmed = Option.isSome(text) ? EffectString.trim(text.value) : '';
        resolved.push({
          digest: trimmed.length === 0 ? undefined : sha256HexSync(trimmed),
          label: token.label,
          writes: token.writes,
        });
      }
      return {checkedAt: now, key: tokenKey(tokens), tokens: resolved};
    });
  const bearerTokens = Effect.gen(function* () {
    const tokens = configuredBearerTokens(yield* current);
    const now = yield* Clock.currentTimeMillis;
    const key = tokenKey(tokens);
    if (
      tokenSnapshot !== undefined &&
      tokenSnapshot.key === key &&
      now - tokenSnapshot.checkedAt < TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS
    )
      return tokenSnapshot.tokens;
    const previous = tokenSnapshot;
    tokenSnapshot = yield* readTokens(tokens, now);
    for (const token of tokenSnapshot.tokens) {
      const before = Option.getOrUndefined(
        EffectArray.findFirst(previous?.tokens ?? [], entry => entry.label === token.label),
      );
      if (before?.digest !== undefined && token.digest === undefined)
        yield* Console.error(
          `Team memory bearer token ${token.label} is missing, empty or unreadable; requests with that token get 401 until a valid token appears.`,
        );
    }
    const groups = sharedSecretGroups(tokenSnapshot.tokens);
    if (groups !== loggedSharedSecrets) {
      loggedSharedSecrets = groups;
      if (groups.length > 0)
        for (const group of EffectString.split('\n')(groups))
          yield* Console.error(
            `Team memory bearer tokens ${group} share one secret. Requests that present it use the least privilege.`,
          );
    }
    return tokenSnapshot.tokens;
  });
  // The webhook secret is read like the token: at most once per check interval, and again when the file changes.
  let webhook: SecretState | undefined;
  const githubWebhookSecret = Effect.gen(function* () {
    const file = (yield* current).githubWebhookSecretFile;
    const now = yield* Clock.currentTimeMillis;
    if (
      webhook !== undefined &&
      webhook.file === file &&
      now - webhook.checkedAt < TEAM_MEMORY_FILE_CHECK_INTERVAL_MILLISECONDS
    )
      return webhook.secret;
    const text = file === undefined ? Option.none() : yield* Effect.option(fs.readFileString(file));
    const trimmed = Option.isSome(text) ? EffectString.trim(text.value) : '';
    webhook = {checkedAt: now, file, secret: trimmed.length === 0 ? undefined : trimmed};
    return webhook.secret;
  });
  return {current, bearerTokens, githubWebhookSecret} satisfies TeamMemoryConfigSource;
});

export type TeamMemoryNotReadyReason =
  | 'readiness-check-failed'
  | 'reader-starting'
  | 'share-not-registered'
  | 'share-not-served'
  | 'share-not-writable'
  | 'share-root-missing'
  | 'token-unavailable';

/** Why the server is not ready. `reason` is a bounded code for `/readyz`; `detail` names paths and goes to stderr only. */
export interface TeamMemoryNotReady {
  readonly detail: string;
  readonly reason: TeamMemoryNotReadyReason;
}

/** Bounded warning codes `/readyz` reports next to a ready answer; the server still serves while one is set. */
export type TeamMemoryReadyWarning = 'embedding-model-unavailable';

/** How long the server waits before it provisions the core embedding model again after a failure. */
export const TEAM_MEMORY_EMBEDDING_RETRY_INTERVAL_MILLISECONDS = 60_000;

/**
 * Runs the embedding model provisioning of the data home once at start (R-SEMANTIC-RECALL). A failure does not stop the
 * server: recall serves lexical results, `/readyz` answers ready with a warning code, and a background fiber of the
 * scope provisions again after each retry interval until it succeeds, then clears the warning. A retry logs its cause
 * only when the text differs from the last logged one.
 */
export const makeTeamMemoryEmbeddingProvisioning = Effect.fnUntraced(function* <E, R>(
  provision: Effect.Effect<unknown, E, R>,
) {
  const unavailable = yield* Ref.make(false);
  const lastLogged = yield* Ref.make<string | undefined>(undefined);
  /** The failure text of one attempt, or undefined when provisioning succeeded. */
  const attempt = provision.pipe(
    Effect.as<string | undefined>(undefined),
    Effect.catchCause(cause => Effect.succeed<string | undefined>(Cause.pretty(cause))),
  );
  const seconds = TEAM_MEMORY_EMBEDDING_RETRY_INTERVAL_MILLISECONDS / 1000;
  const logFailure = (failure: string, prefix: string) =>
    Effect.gen(function* () {
      if ((yield* Ref.get(lastLogged)) === failure) return;
      yield* Ref.set(lastLogged, failure);
      yield* Console.error(`${prefix} (${failure}).`);
    });
  /** One delayed attempt; true once provisioning succeeded. */
  const retryOnce = Effect.gen(function* () {
    yield* Effect.sleep(TEAM_MEMORY_EMBEDDING_RETRY_INTERVAL_MILLISECONDS);
    const failure = yield* attempt;
    if (failure === undefined) {
      yield* Ref.set(unavailable, false);
      yield* Console.error(
        'Team memory embedding model is installed and the warning is cleared; semantic results follow once the vector index for that model is built.',
      );
      return true;
    }
    yield* logFailure(failure, `Team memory still has no embedding model; the next retry is in ${seconds} s`);
    return false;
  });
  const retry = Effect.repeat(retryOnce, {until: installed => installed}).pipe(Effect.asVoid);
  const first = yield* attempt;
  if (first !== undefined) {
    yield* Ref.set(unavailable, true);
    yield* logFailure(
      first,
      `Team memory recall has no embedding model and serves lexical results; provisioning retries every ${seconds} s. Check the model bundled in the executable and the permissions of the data home disk`,
    );
    yield* Effect.forkScoped(retry);
  }
  const warnings = Effect.map(Ref.get(unavailable), (missing): ReadonlyArray<TeamMemoryReadyWarning> =>
    missing ? ['embedding-model-unavailable'] : [],
  );
  return {warnings};
});

/**
 * Checks that every configured share is registered, writable, has its local root on disk, and, with `served`, that
 * the writer serves it, which it does once its onboarding finished.
 */
export const teamMemoryShareReadiness = Effect.fnUntraced(function* (
  runtime: RuntimeConfig,
  config: TeamMemoryServerConfig,
  served?: (share: string) => boolean,
) {
  const fs = yield* FileSystem.FileSystem;
  const teams = (yield* readTeamsFile(runtime)).teams;
  for (const share of config.shares) {
    const team = teams[share.id];
    if (team === undefined)
      return {detail: `share ${share.id} is not in the share registry`, reason: 'share-not-registered'} as const;
    if (shareTeamAccess(team) !== 'read-write')
      return {detail: `share ${share.id} is registered read-only`, reason: 'share-not-writable'} as const;
    if (!(yield* fs.exists(team.worktree).pipe(Effect.orElseSucceed(() => false))))
      return {
        detail: `share ${share.id} local root ${team.worktree} is missing`,
        reason: 'share-root-missing',
      } as const;
    if (served !== undefined && !served(share.id))
      return {detail: `share ${share.id} is not served yet`, reason: 'share-not-served'} as const;
  }
  return undefined;
});

/** Single-server identity: one shared gateway principal. The token label and its write flag travel with the request. */
export interface TeamMemoryRequestIdentity {
  readonly allowedShares: readonly string[];
  readonly client: {readonly name: string | undefined; readonly verified: false};
  readonly principal: 'gateway';
  /** Share id to whether that share accepts remote durable writes. */
  readonly remoteWrites: Readonly<Record<string, boolean>>;
  /** The label of the bearer token that authorized this request. */
  readonly token: string;
  readonly writes: boolean;
}

const CLIENT_NAME_MAX_CHARACTERS = 128;

export function teamMemoryRequestIdentity(
  config: TeamMemoryServerConfig,
  headers: Readonly<Record<string, string | undefined>>,
  token?: {readonly label: string; readonly writes: boolean},
): TeamMemoryRequestIdentity {
  const header = headers['x-forwarded-user-agent'];
  const forwarded = header === undefined ? undefined : EffectString.trim(header);
  const remoteWrites: Record<string, boolean> = {};
  for (const share of config.shares) remoteWrites[share.id] = share.remoteWrites === true;
  return {
    allowedShares: EffectArray.map(config.shares, share => share.id),
    client: {
      name: forwarded ? EffectString.slice(0, CLIENT_NAME_MAX_CHARACTERS)(forwarded) : undefined,
      verified: false,
    },
    principal: 'gateway',
    remoteWrites,
    token: token?.label ?? '',
    // A missing token has no write permission. The caller must pass the matched token.
    writes: token?.writes === true,
  };
}

/**
 * Whether the request token may write. `undefined` when the call has no gateway identity. A team writer then refuses
 * the write.
 */
export function teamMemoryTokenWrites(identity: unknown): boolean | undefined {
  if (!Predicate.isObject(identity) || identity.principal !== 'gateway' || typeof identity.writes !== 'boolean')
    return undefined;
  return identity.writes;
}

/** The live share write flags of a gateway request. `undefined` when the call has no gateway identity. */
const isFlagRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  Predicate.isObject(value) && !EffectArray.isArray(value);

export function teamMemoryRemoteWrites(identity: unknown): Readonly<Record<string, boolean>> | undefined {
  if (!Predicate.isObject(identity) || identity.principal !== 'gateway' || !isFlagRecord(identity.remoteWrites))
    return undefined;
  const remoteWrites: Record<string, boolean> = {};
  for (const [share, allowed] of EffectRecord.toEntries(identity.remoteWrites)) {
    if (typeof allowed === 'boolean') remoteWrites[share] = allowed;
  }
  return remoteWrites;
}

/**
 * The `source_agent_client` value of a server write in a single server: the client name from `X-Forwarded-User-Agent`,
 * else the name that the caller passed, else `mcp`, with the prefix `unverified:`. The gateway principal does not prove
 * the name, and the prefix keeps the share format: it is the same header with a marked value.
 */
export function teamMemorySourceAgentClient(identity: unknown, passed: string | undefined): string {
  const forwarded =
    Predicate.isObject(identity) && Predicate.isObject(identity.client) && typeof identity.client.name === 'string'
      ? identity.client.name
      : undefined;
  const name = EffectString.trim(
    EffectString.replace(
      /[^\x21-\x7e]+/gu,
      '-',
    )(EffectString.slice(0, CLIENT_NAME_MAX_CHARACTERS)(forwarded ?? passed ?? '')),
  );
  return `unverified:${name.length === 0 ? 'mcp' : name}`;
}

export function teamMemoryScope(
  config: TeamMemoryServerConfig,
  user: string,
): CursorCloudMemoryScope & {readonly shares: CursorCloudShareScope[]} {
  return {
    label: 'Team memory',
    mode: 'shared-read-write',
    shares: EffectArray.map(config.shares, share => ({root: cursorCloudMemoryRoot(user, share.id), team: share.id})),
  };
}

/** The config onboarding pass runs this often, so a share added to the config file is served without a restart. */
export const TEAM_MEMORY_SHARE_ONBOARDING_INTERVAL_MILLISECONDS = 15_000;

/** The onboarding of one share, its clone and ingest included, gives up after this; the next pass tries again. */
export const TEAM_MEMORY_SHARE_ONBOARDING_TIMEOUT_MILLISECONDS = 10 * 60 * 1000;

/**
 * Git config of a server clone: an HTTPS transfer slower than 1000 bytes per second for 60 seconds fails, and an SSH
 * connection fails when it does not connect in 30 seconds or the remote does not answer keepalives for 60 seconds, so
 * a stalled remote cannot hold a share. SSH never prompts. It stays in the clone, so later fetches and pushes of the
 * writer get it too. `GIT_SSH_COMMAND` in the environment still wins over it.
 */
const SERVER_CLONE_CONFIG = [
  'http.lowSpeedLimit=1000',
  'http.lowSpeedTime=60',
  'core.sshCommand=ssh -o BatchMode=yes -o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=4',
] as const;

/** What config onboarding needs from the writer. */
export interface TeamMemoryOnboardingTarget {
  readonly hasShare: (share: string) => boolean;
  readonly addShare: (share: {readonly id: string; readonly worktree: string}) => Effect.Effect<void>;
  readonly retainRefreshes: (configured: ReadonlySet<string>) => Effect.Effect<void>;
  /** The files of a new share clone that must not enter the store, because a purge removed them. */
  readonly refuseIngest?: (share: string) => ShareIngestRefusal;
}

/**
 * Onboards one configured share that the writer does not serve yet. A share that is not in the share registry is
 * cloned from its configured `remote` first, as `threadnote share init` does, without a push; the writer pushes its
 * setup commit with the share backlog. An interrupted clone is recovered when it matches exactly. A store sync marker
 * is written before the clone and replaced only after the ingest, so an interrupted ingest makes the writer store
 * follow all of HEAD. The replacement makes the writer journal every memory file of the clone as one `remote` batch
 * before it serves the share, so readers that follow the change feed get them. A share that is registered already is
 * served as it is; the writer role journals its memory files the same way when readers may lack them (see
 * `requireShareJournal`). A share without a remote, a read-only share, or a failed clone is left out and reported by
 * readiness; the next pass tries it again. Concurrent onboardings pass one `registryLock` for the local registration
 * after the clone (the share registry update and the ingest): without it, two new shares overwrite each other's
 * registry entry. The clone itself runs outside the lock, so a stalled clone does not hold another share.
 */
export const onboardTeamMemoryShare = Effect.fnUntraced(function* (
  runtime: RuntimeConfig,
  share: TeamMemoryShare,
  writer: TeamMemoryOnboardingTarget,
  registryLock: Semaphore.Semaphore,
) {
  let team = (yield* readTeamsFile(runtime)).teams[share.id];
  if (team === undefined && share.remote !== undefined) {
    const remote = share.remote;
    const [{recoverShareInit, runShareInit}, {finishShareOnboarding, markShareOnboarding}] =
      yield* fromPromiseInterruptible(
        () => Promise.all([import('../share/admin.js'), import('./reconcile.js')]),
        cause => cause,
      ).pipe(Effect.orDie);
    const cloned = yield* Effect.gen(function* () {
      yield* markShareOnboarding(runtime.agentContextHome, share.id);
      const options = {
        cloneConfig: SERVER_CLONE_CONFIG,
        push: false,
        registryLock,
        setDefault: false,
        team: share.id,
      };
      yield* Effect.gen(function* () {
        if (!(yield* recoverShareInit(runtime, remote, options))) yield* runShareInit(runtime, remote, options);
      }).pipe(Effect.provideService(CurrentShareIngestRefusal, writer.refuseIngest?.(share.id)));
      yield* finishShareOnboarding(runtime.agentContextHome, share.id);
      return true;
    }).pipe(catchLogged(`Team memory share ${share.id}: the clone of its remote failed.`, false));
    if (!cloned) return;
    yield* Console.error(`Team memory share ${share.id} was cloned from its configured remote.`);
    team = (yield* readTeamsFile(runtime)).teams[share.id];
  }
  if (team === undefined || shareTeamAccess(team) !== 'read-write') return;
  yield* writer.addShare({id: share.id, worktree: team.worktree});
});

/**
 * Config onboarding. Each pass stops the refreshes of shares that left the config and starts the onboarding of each
 * configured share that the writer does not serve yet, in its own fiber in the caller scope with a time limit, so a
 * stalled clone never holds another share or the next pass. A share is not routed until its onboarding finishes. A
 * pass returns the fibers that it started. The command and the tool catalog do not change: tools resolve the shares
 * from the config on each call.
 */
export const makeTeamMemoryOnboarding = Effect.fnUntraced(function* (
  runtime: RuntimeConfig,
  writer: TeamMemoryOnboardingTarget,
) {
  const scope = yield* Effect.scope;
  const services = yield* Effect.context<
    FileSystem.FileSystem | Path.Path | Effect.Services<ReturnType<typeof onboardTeamMemoryShare>>
  >();
  const inFlight = new Set<string>();
  const registryLock = yield* Semaphore.make(1);
  return (config: TeamMemoryServerConfig) =>
    Effect.gen(function* () {
      yield* writer.retainRefreshes(new Set(EffectArray.map(config.shares, share => share.id)));
      const started: Fiber.Fiber<void, unknown>[] = [];
      for (const share of config.shares) {
        if (writer.hasShare(share.id) || inFlight.has(share.id)) continue;
        inFlight.add(share.id);
        const onboarding = onboardTeamMemoryShare(runtime, share, writer, registryLock).pipe(
          Effect.timeoutOrElse({
            duration: TEAM_MEMORY_SHARE_ONBOARDING_TIMEOUT_MILLISECONDS,
            orElse: () => Effect.logError(`Team memory share ${share.id}: the onboarding timed out.`),
          }),
          catchLogged(`Team memory share ${share.id}: the onboarding failed.`, undefined),
          Effect.ensuring(
            Effect.sync(() => {
              inFlight.delete(share.id);
            }),
          ),
          Effect.provideContext(services),
        );
        started.push(yield* Effect.forkIn(onboarding, scope));
      }
      return started;
    });
});
